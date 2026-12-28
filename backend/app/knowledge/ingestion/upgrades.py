"""只为已确认的原件版本补建向量，沿用入库任务的检查点和结算。"""
import hashlib
import json
from pathlib import Path
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import func, select

from app.billing.amounts import amount, decimal_string, exact_charge
from app.billing.catalog_prices import resolve_model_quote
from app.billing.credits import CreditError, authorization_hold_amount, ensure_account
from app.billing.workspace import context_for_workspace, multiplier
from app.model_catalog.providers import lock_model_admission
from app.models import Chunk, Document, DocumentStatus, IngestionJob, JobState, KnowledgeBase
from app.operations.audit_log import record_audit
from app.tasks import embed_document
from ..visual import PAGED, original_pdf, page_chunks, visual_kind, visual_model
from .embedding import EmbeddingConfigurationError, OpenAICompatibleEmbeddingProvider
from .embedding_space import managed_route, space_key
from .failures import safe_job_failure
from .jobs import dispatch_pending, job_matches_original


def quote_space(db, account_id, target):
    """按实际结算路径读取售价，不建立计费快照或预留。"""
    context = context_for_workspace(db, account_id)
    try:
        if not target or target["type"] == "managed":
            _, target = managed_route(db, account_id, target)
        if target and target["type"] == "managed":
            price = resolve_model_quote(db, account_id, UUID(target["model_id"]), "embedding",
                mapping_id=UUID(target["mapping_id"]), context=context)
        else:
            raise EmbeddingConfigurationError("请在后台配置向量模型")
    except EmbeddingConfigurationError as exc:
        raise HTTPException(503, "高级检索暂不可用，请联系管理员") from exc
    return target, price, multiplier(context)


def upgrade(db, access, library_id, payload, request):
    whole = payload.scope == "library"
    selected = set(payload.document_ids)
    if (whole and selected) or (not whole and not selected):
        raise HTTPException(422, "请选择文档或整库升级")
    confirming = payload.confirmation is not None
    if confirming:
        lock_model_admission(db)
    library = access.library(db, library_id, write=True)
    query = select(Document).where(Document.knowledge_base_id == library_id,
        Document.is_active.is_(True), Document.status != DocumentStatus.DELETED).order_by(Document.id)
    if not whole:
        query = query.where(Document.id.in_(selected))
    # 与上传、删除保持相同锁顺序。确认时重新读取模式、版本和任务。
    docs = db.scalars(query.with_for_update() if confirming else query).all()
    if not whole and len(docs) != len(selected):
        raise HTTPException(404, "文档不存在或无权访问")
    if confirming:
        library = db.get(KnowledgeBase, library_id, with_for_update=True, populate_existing=True)
        access.library(db, library_id, write=True)
    targets = {d.id: d for d in docs if d.search_mode == "economy"}
    if any(d.status in (DocumentStatus.QUEUED, DocumentStatus.PROCESSING) for d in targets.values()):
        raise HTTPException(409, "请等待文档解析结束后再升级")
    previous = {}
    # 只取重试链末端，避免相同时间戳让已被重试的失败任务再次入队。
    retried = select(IngestionJob.retry_of).where(IngestionJob.retry_of.is_not(None))
    for job in db.scalars(select(IngestionJob).where(IngestionJob.document_id.in_(targets.keys()),
            IngestionJob.upgrade_account_id.is_not(None), IngestionJob.id.not_in(retried)).order_by(IngestionJob.created_at.desc(),
            IngestionJob.updated_at.desc(), IngestionJob.id.desc())):
        if job_matches_original(targets[job.document_id], job):
            previous.setdefault(job.document_id, job)
    counts = {key: (total, missing, pending) for key, total, missing, pending in db.execute(select(Chunk.document_id,
        func.sum(Chunk.token_count), func.sum(Chunk.token_count).filter(Chunk.pending_embedding.is_(None)),
        func.count(Chunk.id).filter(Chunk.pending_embedding.is_(None)))
        .where(Chunk.document_id.in_(targets.keys())).group_by(Chunk.document_id))}
    plans, quotes, versions = [], {}, []
    estimate, hold = amount(0), 0
    unavailable = 0
    for doc in targets.values():
        old = previous.get(doc.id)
        if old and old.state in (JobState.QUEUED, JobState.RUNNING):
            continue
        if doc.status != DocumentStatus.READY or doc.id not in counts:
            unavailable += 1
            continue
        if old and (safe_job_failure(old, doc) or {}).get("code") == "needs_reconciliation":
            raise HTTPException(409, "有升级费用待核对，请联系管理员后再试")
        target = doc.pending_embedding_space or (old.embedding_target if old else None)
        key = space_key(target) if target else None
        if key not in quotes:
            quotes[key] = quote_space(db, library.account_id, target)
        descriptor, price, factor = quotes[key]
        total, missing, pending = counts[doc.id]
        multimodal = visual_model(descriptor["upstream_model"])
        if Path(doc.filename).suffix.lower() in PAGED:
            if not multimodal:
                raise HTTPException(503, "图文检索暂不可用，请联系管理员")
            pages = [c for c in doc.chunks if visual_kind(c)]
            if not pages:
                try:
                    _, pages = page_chunks(original_pdf(doc), doc.filename)
                except Exception as exc:
                    raise HTTPException(409, "原件暂时无法分页，请核对文件后重试") from exc
            remaining = [c for c in pages if c.pending_embedding is None]
            pending = len(remaining)
            # 用两种模型实测的平均图片用量估算；结算以响应中的实际用量为准。
            image_tokens = 945 if descriptor["upstream_model"].startswith("qwen3-vl-embedding") else 402
            missing = sum(image_tokens + (min(len(c.text), 1700)+2)//3 for c in remaining)
        units = missing or 0
        if price["unit"] == "requests":
            size = 1 if multimodal else OpenAICompatibleEmbeddingProvider.MAX_BATCH_SIZE
            units = (pending + size - 1) // size
        estimate += amount(exact_charge(units, price) * factor)
        if (units and exact_charge(1, price)):
            hold = authorization_hold_amount()
        versions.append((doc.id, doc.original_revision, doc.content_hash, old.id if old else None,
                         space_key(descriptor), units, price, factor))
        plans.append((doc, old, descriptor))
    if not whole and unavailable:
        raise HTTPException(409, "请先完成所选文档的解析")
    changes_default = whole and library.search_mode == "economy"
    signature = json.dumps([access.user_id, library_id, payload.scope, sorted(selected), changes_default,
                            versions, unavailable], sort_keys=True, default=str)
    confirmation = hashlib.sha256(signature.encode()).hexdigest()
    result = {"count": len(plans), "skipped": len(docs) - len(plans), "unavailable": unavailable,
              "changes_default": changes_default, "estimated_credits": decimal_string(estimate),
              "confirmation": confirmation}
    if not confirming or not (plans or changes_default):
        return result
    if payload.confirmation != confirmation:
        raise HTTPException(409, "文档或费用已变化，请重新确认升级")
    if plans and ensure_account(db, library.account_id).balance < max(hold, estimate):
        raise CreditError()
    if changes_default:
        library.search_mode = "smart"
    queued = []
    for doc, old, descriptor in plans:
        job = IngestionJob(document_id=doc.id, original_hash=doc.content_hash,
            original_revision=doc.original_revision, phase="indexing", submission_pending=True,
            upgrade_account_id=access.user_id, embedding_rebuild=True, embedding_target=descriptor,
            retry_of=old.id if old else None, metering_id=(old.metering_id or old.id) if old else None)
        db.add(job)
        queued.append(job)
    db.flush()
    messages = [(str(job.document_id), str(job.id)) for job in queued]
    record_audit(db, owner_user_id=library.account_id, actor_user_id=access.user_id,
        action="knowledge_base.upgraded", resource_type="knowledge_base", resource_id=library_id,
        metadata={**result, "scope": payload.scope}, request=request)
    db.commit()
    for identifiers in messages:
        dispatch_pending(embed_document, *identifiers)
    return result
