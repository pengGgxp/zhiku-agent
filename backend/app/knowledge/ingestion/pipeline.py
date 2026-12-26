import hashlib
import random
from datetime import timedelta
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm.attributes import flag_modified

from ...identity.auth import aware, now
from app.billing.credits import CreditError, authorization_hold, authorization_hold_amount, release_embedding_hold, settle_usage, reconcile_hold
from app.infra.db import SessionLocal
from ...models import Chunk, Document, DocumentStatus, EmbeddingStatus, IngestionJob, JobState, KnowledgeBaseStatus, KnowledgeBase, User
from app.infra.storage import download_fileobj
from app.infra.upstream_retries import TRANSIENT_STATUS, retry_scope
from app.billing.workspace import document_snapshot
from app.model_catalog.providers import lock_model_admission
from .docmind import ParsingCancelled
from .embedding import EmbeddingConfigurationError, EmbeddingProviderError, INGESTION_RETRY, OpenAICompatibleEmbeddingProvider
from .embedding_space import active_vector, clear_staging, legacy_space, managed_route, space_key, spaces_equal
from .parsed_document import parsed_chunks
from .recovery import worker_claim
from .document_parsing import (ocr_storage, cleanup_ocr_object, matches_original, check_parsing, parse_for_ingestion, parse_batched_pdf)


def process_document(task, job_id: str, *, prepared_content: bytes | None = None) -> None:
    job_id = UUID(str(job_id))
    with SessionLocal() as session, worker_claim(session, job_id) as acquired:
        if acquired:
            _process_document(task, session, job_id, prepared_content)


def _process_document(task, session, job_id, prepared_content):
    job = None
    try:
        document_id = session.scalar(select(IngestionJob.document_id).where(IngestionJob.id == job_id))
        if document_id is None:
            return
        document = session.get(Document, document_id, with_for_update=True)
        job = session.get(IngestionJob, job_id, with_for_update=True)
        if job is None or job.state != JobState.QUEUED or job.phase == "indexing":
            return
        if document is None:
            from .failures import failure, log_worker_failure
            job.phase = job.phase or "parsing"
            job.state = JobState.FAILED
            job.failure = failure(
                job.phase, "not_found", "任务或文档已不存在，请刷新列表",
                request_id=str(job.id),
            )
            job.error_detail = job.failure["message"]
            session.commit()
            log_worker_failure(
                stage=job.phase,
                route="/jobs/{job_id}",
                request_id=job.failure["request_id"],
                job_id=str(job.id),
                document_id=str(job.document_id),
                status=404,
                code=job.failure["code"],
                retryable=False,
                exception_type="DocumentNotFound",
            )
            return
        if job.retry_after is not None and aware(job.retry_after) > now():
            return
        if not matches_original(document, job):
            job.state = JobState.CANCELLED
            job.error_detail = "Document deleted"
            session.commit()
            return

        if job.metering_id is None:
            job.metering_id = job.id
        job.failure = None
        job.phase = "parsing"
        job.retry_after = None
        job.submission_pending = False
        job.state = JobState.RUNNING
        document.status = DocumentStatus.PROCESSING
        session.commit()

        if prepared_content is None:
            with download_fileobj(document.object_key) as source:
                content = source.read()
        else:
            content = prepared_content
        check_parsing(session, document, job)
        if job.original_hash is not None and hashlib.sha256(content).hexdigest() != job.original_hash:
            raise ValueError("Original content checksum does not match the ingestion job")
        parsed = parse_for_ingestion(session, job, document, content)
        if not parsed.text.strip():
            raise ValueError("The document parser produced no text")
        check_parsing(session, document, job, lock=True)
        document.parsed_text = parsed.text
        document.parser_name = parsed.parser_name
        document.embedding_space = document.embedding_space_key = document.pending_embedding_space = None
        document.chunks.clear()
        document.chunks.extend(
            Chunk(
                ordinal=draft.ordinal,
                text=draft.text,
                token_count=draft.token_count,
                char_start=draft.char_start,
                char_end=draft.char_end,
                heading_path=draft.heading_path,
                content_hash=draft.content_hash,
                source_locations=locations,
            )
            for draft, locations in parsed_chunks(parsed)
        )
        if not document.chunks:
            raise ValueError("The document did not produce any chunks")
        document.error_detail = None
        document.status = DocumentStatus.PROCESSING
        job.phase = "parsing"
        job.state = JobState.SUCCEEDED
        if document.search_mode == "economy":
            for chunk in document.chunks:
                chunk.embedding_status = EmbeddingStatus.SKIPPED
            document.status = DocumentStatus.READY
            if document.knowledge_base.status != KnowledgeBaseStatus.ARCHIVED:
                document.knowledge_base.status = KnowledgeBaseStatus.READY
            session.commit()
            return
        embedding_job = IngestionJob(document_id=document.id, phase="indexing",
                                     original_hash=job.original_hash, original_revision=document.original_revision,
                                     metering_id=job.metering_id or job.id,
                                     submission_pending=True)
        session.add(embedding_job)
        session.flush()
        session.commit()
        from ...tasks import embed_document
        embed_document.delay(str(document.id), str(embedding_job.id))
    except ParsingCancelled:
        session.rollback()
        job = session.get(IngestionJob, job_id)
        if job is not None and job.state == JobState.RUNNING:
            job.state = JobState.CANCELLED
            job.error_detail = "Document deleted or processing cancelled"
            session.commit()
    except Exception as exc:
        session.rollback()
        document_id = session.scalar(select(IngestionJob.document_id).where(IngestionJob.id == job_id))
        document = session.get(Document, document_id, with_for_update=True) if document_id else None
        job = session.get(IngestionJob, job_id, with_for_update=True)
        retryable = False
        if job is not None:
            if job.state == JobState.CANCELLED or (document and not matches_original(document, job)):
                if job.state != JobState.CANCELLED:
                    job.state = JobState.CANCELLED
                    session.commit()
                return
            if job.state == JobState.SUCCEEDED:
                # Broker delivery may fail after parsing was committed.
                raise
            job.phase = job.phase or "parsing"
            from .failures import failure, processing_failure, uncertain_submission
            reconciliation = getattr(exc, "uncertain", False) or bool(document and uncertain_submission(document))
            retryable = (
                not reconciliation
                and (
                    isinstance(exc, (ConnectionError, TimeoutError))
                    or bool(getattr(exc, "retryable", False))
                )
                and job.retry_attempts < task.max_retries
            )
            delay = 2 ** job.retry_attempts + random.uniform(0, 0.5)
            job.failure = (
                failure(job.phase, "needs_reconciliation", "付费解析请求结果需要核对，暂不能重复提交",
                        request_id=str(job.metering_id or job.id))
                if reconciliation else processing_failure(job.phase, exc, str(job.id))
            )
            if retryable:
                job.retry_attempts += 1
                job.failure["retryable"] = True
                job.failure["message"] = "服务暂时不可用，正在等待自动重试"
            document = session.get(Document, job.document_id)
            if retryable:
                job.state = JobState.QUEUED
                job.error_detail = None
                job.retry_after = now() + timedelta(seconds=delay)
                job.submission_pending = True
                if document is not None:
                    document.status = DocumentStatus.PROCESSING
                    document.error_detail = None
                    if document.knowledge_base.status != KnowledgeBaseStatus.ARCHIVED:
                        document.knowledge_base.status = KnowledgeBaseStatus.PROCESSING
            else:
                job.state = JobState.FAILED
                job.error_detail = job.failure["message"]
                job.retry_after = None
            if document is not None and not retryable:
                document.status = DocumentStatus.FAILED
                document.error_detail = job.failure["message"]
                if document.knowledge_base.status != KnowledgeBaseStatus.ARCHIVED:
                    document.knowledge_base.status = KnowledgeBaseStatus.ERROR
            session.commit()
            from .failures import log_worker_failure
            failure_detail = job.failure or {}
            log_worker_failure(
                stage=job.phase or "parsing",
                route="/jobs/{job_id}",
                request_id=failure_detail.get("request_id") or str(job.id),
                job_id=str(job.id),
                document_id=str(job.document_id),
                code=failure_detail.get("code"),
                retryable=bool(failure_detail.get("retryable")),
                exception_type=type(exc).__name__,
            )
            if retryable:
                raise task.retry(exc=exc, countdown=delay)
        else:
            from .failures import log_worker_failure
            log_worker_failure(
                stage="parsing",
                route="/jobs/{job_id}",
                request_id=str(job_id),
                job_id=str(job_id),
                code="job_not_found",
                exception_type=type(exc).__name__,
            )
        raise


class EmbeddingCancelled(Exception):
    pass


def embed_document(document_id: str, job_id: str) -> None:
    document_id, job_id = UUID(str(document_id)), UUID(str(job_id))
    with SessionLocal() as session, worker_claim(session, job_id) as acquired:
        if acquired:
            _embed_document(session, document_id, job_id)


def _embed_document(session, document_id, job_id):
    claimed = False
    account_id = None
    metering_id = None
    chunks = []
    pending = []
    provider = None
    descriptor = None
    staging = False
    preserving = False
    managed = False
    batch_snapshot = None
    with session:
        def target(*, lock=False):
            # Keep the same lock order as cancel, retry and delete.
            document = session.get(Document, document_id, with_for_update=lock, populate_existing=True)
            job = session.get(IngestionJob, job_id, with_for_update=lock, populate_existing=True)
            return document, job

        def active(document, job):
            return (document is not None and (document.status == DocumentStatus.PROCESSING
                        or job is not None and job.embedding_rebuild and document.status == DocumentStatus.READY)
                    and job is not None and job.state == JobState.RUNNING and matches_original(document, job))

        def require_active(*, lock=False):
            document, job = target(lock=lock)
            if not active(document, job):
                raise EmbeddingCancelled()
            return document, job

        def check_upgrade_access(document, job):
            if not job.upgrade_account_id:
                return
            library = session.get(KnowledgeBase, document.knowledge_base_id, populate_existing=True)
            user = session.get(User, job.upgrade_account_id, populate_existing=True)
            if (not user or user.is_suspended or library.account_id != job.upgrade_account_id
                    or library.status == KnowledgeBaseStatus.ARCHIVED):
                raise EmbeddingConfigurationError("升级权限已失效")

        def check_active():
            require_active()
            session.rollback()

        def retry_progress(progress):
            _, job = require_active(lock=True)
            job.retry_progress = progress
            session.commit()

        def set_batch_submitting(value):
            nonlocal batch_snapshot
            if managed and value and batch_snapshot is None:
                # 此分支会创建计费快照，须先于文档、任务和余额锁获取准入锁。
                lock_model_admission(session)
            document, job = require_active(lock=True)
            if value:
                check_upgrade_access(document, job)
            if managed and value and batch_snapshot is None:
                from ..search_usage import reserve_call
                first = next(chunk.ordinal for chunk in pending if chunk.pending_embedding is None)
                batch_snapshot = reserve_call(session, account_id, None, metering_id, "embedding",
                    f"embedding:{first}", mapping_id=UUID(descriptor["mapping_id"]),
                    model_id=UUID(descriptor["model_id"]), attempt_id=job_id)
            job.embedding_submitting = value
            session.commit()

        def persist_batch(offset, vectors):
            nonlocal batch_snapshot
            _, job = require_active(lock=True)
            batch = pending[offset:offset + len(vectors)]
            if len(batch) != len(vectors):
                raise ValueError("Embedding provider returned an unexpected number of vectors")
            for chunk, vector in zip(batch, vectors, strict=True):
                if staging:
                    chunk.pending_embedding = vector
                else:
                    chunk.embedding = vector
                if not preserving:
                    chunk.embedding_status = EmbeddingStatus.READY
                    chunk.embedding_error = None
            if managed:
                from ..search_usage import settle_measured

                settle_measured(session, account_id, None, metering_id, "embedding", batch_snapshot,
                    provider.last_input_tokens, f"embedding:{batch[0].ordinal}",
                    metadata={"document_id": str(document_id), "embedding_space_key": space_key(descriptor)})
            job.embedding_submitting = False
            session.commit()
            batch_snapshot = None

        def mark_ready(document, job):
            document.status = DocumentStatus.READY
            document.error_detail = None
            if document.knowledge_base.status != KnowledgeBaseStatus.ARCHIVED:
                document.knowledge_base.status = KnowledgeBaseStatus.READY
            job.state = JobState.SUCCEEDED
            job.failure = None
            job.retry_progress = None
            job.retry_after = None
            job.submission_pending = False

        try:
            document, job = target(lock=True)
            if document is None or job is None or job.document_id != document_id or job.state != JobState.QUEUED:
                return
            if document.search_mode == "economy" and not (job.upgrade_account_id and job.embedding_rebuild):
                job.state, job.submission_pending = JobState.CANCELLED, False
                session.commit()
                return
            if not matches_original(document, job):
                job.state, job.error_detail = JobState.CANCELLED, "Document deleted"
                session.commit()
                return
            if job.retry_after is not None and aware(job.retry_after) > now():
                return
            chunks = session.scalars(select(Chunk).where(Chunk.document_id == document_id)
                                     .order_by(Chunk.ordinal)).all()
            other_running_job = session.scalar(select(IngestionJob.id).where(
                IngestionJob.document_id == document_id,
                IngestionJob.id != job_id,
                IngestionJob.state == JobState.RUNNING,
            ).limit(1))
            if other_running_job:
                return
            preserving = job.embedding_rebuild and document.status == DocumentStatus.READY
            if not chunks:
                job.state = JobState.RUNNING
                job.phase = "indexing"
                document.status = DocumentStatus.PROCESSING
                session.commit()
                claimed = True
                raise ValueError("The document has no chunks to embed")
            job.state, job.error_detail, job.retry_progress = JobState.RUNNING, None, None
            job.phase = "indexing"
            job.failure = None
            job.retry_after = None
            job.submission_pending = False
            if not preserving:
                document.status, document.error_detail = DocumentStatus.PROCESSING, None
            account_id = document.knowledge_base.account_id
            if job.metering_id is None:
                job.metering_id = job.id
            metering_id = job.metering_id
            session.commit()
            claimed = True

            # 先锁准入再锁文档和任务；提交目标空间后才允许向上游发送请求。
            lock_model_admission(session)
            document, job = require_active(lock=True)
            check_upgrade_access(document, job)
            target_space = job.embedding_target or document.pending_embedding_space
            # 改版前未完成的初次入库，若已经落了旧向量，则只能沿用旧路径。
            partial_legacy = (not job.embedding_rebuild and not target_space
                              and any(chunk.embedding is not None for chunk in chunks))
            if not partial_legacy and (not target_space or target_space.get("type") == "managed"):
                quote, descriptor = managed_route(session, account_id, target_space)
                if target_space and not quote:
                    raise EmbeddingConfigurationError("已绑定的 Embedding 映射不可用")
                if quote:
                    provider = OpenAICompatibleEmbeddingProvider(quote=quote)
                    managed = True
            if provider is None:
                provider = OpenAICompatibleEmbeddingProvider()
                # 历史部分索引的身份未知，不能将剩余请求的身份反写给老向量。
                if not partial_legacy and getattr(provider, "status", None):
                    descriptor = legacy_space(provider)
                if target_space and not spaces_equal(target_space, descriptor):
                    raise EmbeddingConfigurationError("旧 Embedding 环境已变化，需重新索引")
            staging = managed or job.embedding_rebuild
            if descriptor:
                job.embedding_target = descriptor
                document.pending_embedding_space = descriptor
            pending = [chunk for chunk in chunks
                if (chunk.pending_embedding is None if staging else
                    chunk.embedding_status != EmbeddingStatus.READY or chunk.embedding is None)]
            if not preserving:
                for chunk in pending:
                    chunk.embedding_status, chunk.embedding_error = EmbeddingStatus.RUNNING, None
            if not managed:
                pricing_context = document_snapshot(session, account_id, metering_id, "embedding_tokens", "embedding")
                authorization_hold(session, account_id, None, job_id, authorization_hold_amount())
            session.commit()
            if pending:
                with retry_scope(check_active=check_active):
                    vectors = provider.embed_texts(
                        [chunk.text for chunk in pending], retry_policy=INGESTION_RETRY, retry_progress=retry_progress,
                        batch_start=lambda: set_batch_submitting(True),
                        batch_rejected=lambda: set_batch_submitting(False),
                        batch_success=persist_batch)
            else:
                vectors = []
            if len(vectors) != len(pending):
                raise ValueError("Embedding provider returned an unexpected number of vectors")

            document, job = require_active(lock=True)
            if staging and any(chunk.pending_embedding is None for chunk in chunks):
                raise ValueError("Embedding results are incomplete")
            if staging:
                for chunk in chunks:
                    if managed:
                        chunk.catalog_embedding = chunk.pending_embedding
                        # 可变维度列的旧值与新值长度可能不同；不让 ORM 对 NumPy 向量逐项拷比。
                        flag_modified(chunk, "catalog_embedding")
                    else:
                        chunk.embedding = chunk.pending_embedding
                        flag_modified(chunk, "embedding")
                    chunk.embedding_status, chunk.embedding_error = EmbeddingStatus.READY, None
            if descriptor:
                document.embedding_space = descriptor
                document.embedding_space_key = space_key(descriptor)
            clear_staging(document)
            if any(active_vector(chunk, document) is None or chunk.embedding_status != EmbeddingStatus.READY
                   for chunk in chunks):
                raise ValueError("Embedding results are incomplete")
            if not managed:
                settle_usage(session, account_id, None, metering_id, "embedding_tokens",
                             sum(max(chunk.token_count, 0) for chunk in chunks),
                             event_key="embedding", metadata={"document_id": str(document_id)},
                             pricing_context=pricing_context)
                reconcile_hold(session, account_id, None, job_id, 0, authorization_hold_amount())
            document.search_mode = "smart"
            mark_ready(document, job)
            session.commit()
        except Exception as exc:
            session.rollback()
            if not claimed:
                raise
            document, job = target(lock=True)
            if managed and batch_snapshot is not None:
                from ..search_usage import abort_call
                abort_call(session, account_id, batch_snapshot,
                           uncertain=bool(job and job.embedding_submitting))
            if not active(document, job):
                if managed and batch_snapshot is not None:
                    session.commit()
                else:
                    session.rollback()
                if isinstance(exc, EmbeddingCancelled):
                    return
                raise
            from .failures import log_worker_failure, processing_failure
            failure_detail = processing_failure("indexing", exc, str(metering_id or job.id))
            if isinstance(exc, EmbeddingProviderError):
                retryable = not exc.uncertain and (
                    exc.status in TRANSIENT_STATUS or exc.status is None
                ) and not exc.permanent_quota
                message = exc.user_message
                if exc.uncertain:
                    failure_detail.update(
                        code="needs_reconciliation",
                        message="索引请求结果需要核对，暂不能重复提交",
                        retryable=False,
                    )
                elif exc.permanent_quota:
                    failure_detail.update(code="quota_exceeded", message=message, retryable=False)
                elif exc.status == 429:
                    failure_detail.update(code="rate_limited", message=message, retryable=retryable)
                elif exc.status in (400, 413, 422):
                    failure_detail.update(code="invalid_request", message=message, retryable=False)
                elif exc.status in (401, 403, 404):
                    failure_detail.update(code="indexing_unavailable", message=message, retryable=False)
                else:
                    failure_detail.update(code="service_unavailable", message=message, retryable=retryable)
            elif isinstance(exc, EmbeddingConfigurationError):
                message = "索引服务暂不可用，请联系管理员"
                failure_detail.update(code="indexing_unavailable", message=message, retryable=False)
                retryable = False
            elif isinstance(exc, CreditError):
                message = "额度不足，请补充后重试"
                failure_detail.update(code="quota_exceeded", message=message, retryable=False)
                retryable = False
            else:
                message = failure_detail["message"]
                retryable = bool(failure_detail.get("retryable"))
                failure_detail["retryable"] = retryable
            if job.embedding_submitting:
                failure_detail.update(code="needs_reconciliation", retryable=False,
                                      message="索引请求结果需要核对，暂不能重复提交")
                message = failure_detail["message"]
                retryable = False
            if failure_detail["code"] != "needs_reconciliation":
                release_embedding_hold(session, account_id, job_id)
            for chunk in session.scalars(select(Chunk).where(Chunk.document_id == document_id)):
                if chunk.embedding_status == EmbeddingStatus.RUNNING:
                    chunk.embedding_status, chunk.embedding_error = EmbeddingStatus.FAILED, message
            if not preserving:
                document.status, document.error_detail = DocumentStatus.FAILED, message
                if document.knowledge_base.status != KnowledgeBaseStatus.ARCHIVED:
                    document.knowledge_base.status = KnowledgeBaseStatus.ERROR
            job.state, job.failure = JobState.FAILED, failure_detail
            job.error_detail, job.retry_progress = message, None
            job.retry_after = None
            job.submission_pending = False
            session.commit()
            log_worker_failure(
                stage="indexing",
                route="/jobs/{job_id}",
                request_id=failure_detail.get("request_id") or str(job.id),
                job_id=str(job.id),
                document_id=str(document_id),
                code=failure_detail.get("code") or "indexing_failed",
                retryable=retryable,
                exception_type=type(exc).__name__,
            )
            if not isinstance(exc, EmbeddingCancelled):
                raise


def cleanup_parsing_objects(factory):
    with factory() as db:
        storage = ocr_storage(db)
        if storage:
            from ...conversations.attachments import cleanup
            cleanup(db, storage)
            document_ids = db.scalars(select(Document.id).where(Document.parsing_metadata.is_not(None))).all()
            for document_id in document_ids:
                document = db.get(Document, document_id, with_for_update=True, populate_existing=True)
                if document is None:
                    db.rollback()
                    continue
                metadata = document.parsing_metadata or {}
                changed = False
                for part in metadata.get("parts", []):
                    if part.get("object_key") and (part["status"] == "complete" or document.status == DocumentStatus.DELETED):
                        if cleanup_ocr_object(storage, part["object_key"]):
                            part.pop("object_key")
                            changed = True
                if changed:
                    from sqlalchemy.orm.attributes import flag_modified
                    flag_modified(document, "parsing_metadata")
                db.commit()
