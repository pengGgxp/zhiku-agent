from contextlib import contextmanager
from datetime import timedelta
from decimal import Decimal
from uuid import uuid4

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy import select, text
from sqlalchemy.exc import OperationalError

from app.identity import auth
from app.infra.config import Settings
from app.infra.db import Session
from app.knowledge import retrieval
from app.knowledge.ingestion import pipeline
from app.knowledge.ingestion.embedding import OpenAICompatibleEmbeddingProvider
from app.knowledge.ingestion.jobs import retry_job
from app.model_catalog.shared_providers import VersionInput, delete_global
from app.models import (BillingSnapshot, Document, DocumentStatus, IngestionJob, JobState, KnowledgeBase,
                        LoginSession, SearchModelSettings, SiteModelProvider, UsageEvent)
from test_auth_postgres import auth_postgres  # noqa: F401
from test_retrieval import add_document, retrieval_client  # noqa: F401
from test_unified_retrieval import add_library, configure, index_doc, isolated_retrieval_client, select_default


@pytest.fixture
def search_account(auth_postgres, monkeypatch):
    with Session(auth_postgres) as db:
        user = auth.create_user(db, f"archive-search-{uuid4().hex}@example.com", "Archive search")
        user_id, token = user.id, auth.digest(uuid4().hex)
        db.add(LoginSession(user_id=user_id, token_hash=token, csrf_token=uuid4().hex,
                            expires_at=auth.now() + timedelta(hours=1)))
        db.commit()
        library_id = add_library(db, user_id).id
    # 只模拟外部请求，避免继承测试进程的旧环境向量线路。
    monkeypatch.setattr(retrieval, "OpenAICompatibleEmbeddingProvider",
                        lambda quote=None: OpenAICompatibleEmbeddingProvider(Settings(), quote=quote))
    return auth.Access(user_id, token), library_id


@contextmanager
def default_model(engine, capability, model_id):
    attribute = f"{capability}_model_id"
    with Session(engine) as db:
        settings = db.get(SearchModelSettings, 1, with_for_update=True)
        previous = getattr(settings, attribute)
        setattr(settings, attribute, model_id)
        db.commit()
    try:
        yield
    finally:
        with Session(engine) as db:
            settings = db.get(SearchModelSettings, 1, with_for_update=True)
            setattr(settings, attribute, previous)
            db.commit()


def archive(engine, mapping_id):
    with Session(engine) as db:
        # 在上游请求内调用时，若检索仍持准入锁就会超时，而非挂住测试。
        db.execute(text("SET LOCAL lock_timeout = '2s'"))
        mapping = db.get(SiteModelProvider, mapping_id)
        delete_global(mapping_id, VersionInput(version=mapping.version), db=db, actor=None)


def assert_archive_blocked(engine, mapping_id):
    with pytest.raises(HTTPException) as exc:
        archive(engine, mapping_id)
    assert exc.value.status_code == 409 and "在途任务或现有向量索引" in exc.value.detail


def assert_admission_lock_held(engine):
    # 另一连接无法在路由阶段取得归档所需的排他锁。
    with Session(engine) as db, pytest.raises(OperationalError) as exc:
        db.execute(text("SELECT id FROM model_billing_settings WHERE id = 1 FOR UPDATE NOWAIT"))
    assert exc.value.orig.sqlstate == "55P03"


def test_rerank_protects_only_frozen_candidates_until_settlement(auth_postgres, search_account, monkeypatch):
    engine, (access, library_id) = auth_postgres, search_account
    with Session(engine) as db:
        library = db.get(KnowledgeBase, library_id)
        add_document(db, library, "orchid orchid orchid orchid")
        second = add_document(db, library, "orchid").id
        model, primary = configure(db, monkeypatch, "rerank", "archive-primary")
        _, backup = configure(db, monkeypatch, "rerank", "archive-backup")
        _, disabled = configure(db, monkeypatch, "rerank", "archive-disabled")
        backup.model_id = disabled.model_id = model.id
        primary.priority, backup.priority, disabled.enabled = 10, 0, False
        backup.legacy_cost_prices = {"rerank": {"unit": "requests", "unit_size": 1, "credits_per_unit": "0.03"}}
        model_id, primary_id, backup_id, disabled_id = model.id, primary.id, backup.id, disabled.id
        db.commit()

    called = []
    reserve_rerank = retrieval.reserve_rerank

    def reserve(*args, **kwargs):
        assert_admission_lock_held(engine)
        return reserve_rerank(*args, **kwargs)

    monkeypatch.setattr(retrieval, "reserve_rerank", reserve)

    def fake_post(url, **kwargs):
        called.append(kwargs["json"]["model"])
        with Session(engine) as db:
            running = db.scalars(select(BillingSnapshot).where(BillingSnapshot.account_id == access.user_id,
                BillingSnapshot.event_key == "rerank", BillingSnapshot.status == "running")).one()
            assert running.context["rerank_candidate_mapping_ids"] == [str(primary_id), str(backup_id)]
        assert_archive_blocked(engine, backup_id)
        if "archive-primary" in url:
            assert_archive_blocked(engine, primary_id)
            archive(engine, disabled_id)
            return httpx.Response(429)
        return httpx.Response(200, json={"results": [{"index": 1, "relevance_score": 0.9}]})

    monkeypatch.setattr(httpx, "post", fake_post)
    with default_model(engine, "rerank", model_id), Session(engine) as db:
        result = retrieval.retrieve_knowledge_base(library_id, "orchid", db, access)
    assert called == ["upstream-archive-primary", "upstream-archive-backup"]
    assert result.results[0].chunk.document_id == second
    assert "rerank_candidate_mapping_ids" not in result.trace.search_models["rerank"]
    archive(engine, primary_id)
    archive(engine, backup_id)
    with Session(engine) as db:
        assert db.get(SiteModelProvider, backup_id) is None
        assert db.get(SiteModelProvider, backup_id, execution_options={"include_deleted": True}).deleted_at
        snapshot = db.scalars(select(BillingSnapshot).where(BillingSnapshot.account_id == access.user_id,
            BillingSnapshot.request_id == result.trace.id, BillingSnapshot.event_key == "rerank")).one()
        assert snapshot.status == "complete"
        assert snapshot.context["rerank_candidate_mapping_ids"] == [str(primary_id), str(backup_id)]
        usage = db.scalars(select(UsageEvent).where(UsageEvent.account_id == access.user_id,
            UsageEvent.request_id == result.trace.id)).one()
        assert (usage.credits, usage.policy_snapshot["mapping_id"]) == (Decimal("0.1"), str(backup_id))
        assert Decimal(usage.policy_snapshot["cost_credits"]) == Decimal("0.03")


def test_embedding_job_switch_blocks_archive_and_keeps_old_history(auth_postgres, search_account, monkeypatch):
    engine, (access, library_id) = auth_postgres, search_account
    with Session(engine) as db:
        _, old = configure(db, monkeypatch, "embedding", "archive-old", unit="free")
        new_model, new = configure(db, monkeypatch, "embedding", "archive-new", unit="free", dimension=4)
        document = index_doc(db, db.get(KnowledgeBase, library_id), old, "stable original")
        document_id, original_space = document.id, document.embedding_space
        db.add(IngestionJob(document_id=document_id, phase="indexing", state=JobState.FAILED,
                            embedding_target=original_space, original_hash=document.content_hash,
                            original_revision=document.original_revision))
        job = IngestionJob(document_id=document_id, phase="indexing", embedding_rebuild=True,
                           original_hash=document.content_hash, original_revision=document.original_revision)
        db.add(job)
        db.flush()
        job_id, old_id, new_id, model_id = job.id, old.id, new.id, new_model.id
        db.commit()

    managed_route = pipeline.managed_route

    def route(*args, **kwargs):
        assert_admission_lock_held(engine)
        return managed_route(*args, **kwargs)

    monkeypatch.setattr(pipeline, "managed_route", route)

    def fake_post(url, **kwargs):
        assert url == "https://archive-new.invalid/v1/embeddings"
        with Session(engine) as db:
            running = db.get(IngestionJob, job_id)
            assert running.state == JobState.RUNNING and running.embedding_target["mapping_id"] == str(new_id)
            assert db.get(Document, document_id).embedding_space == original_space
        assert_archive_blocked(engine, old_id)
        assert_archive_blocked(engine, new_id)
        return httpx.Response(200, json={"data": [{"index": 0, "embedding": [1, 0, 0, 0]}]})

    monkeypatch.setattr(httpx, "post", fake_post)
    with default_model(engine, "embedding", model_id), Session(engine) as db:
        pipeline._embed_document(db, document_id, job_id)
    assert_archive_blocked(engine, new_id)
    archive(engine, old_id)
    with Session(engine) as db:
        document = db.get(Document, document_id)
        assert document.embedding_space["mapping_id"] == str(new_id)
        assert len(document.chunks[0].catalog_embedding) == 4
        failed = next(job for job in document.jobs if job.state == JobState.FAILED)
        assert failed.embedding_target == original_space


def test_archive_first_does_not_send_or_switch_retry_space(isolated_retrieval_client, monkeypatch):
    _, db, account_id = isolated_retrieval_client
    library = add_library(db, account_id)
    model, old = configure(db, monkeypatch, "embedding", "archived-space", unit="free")
    _, alternative = configure(db, monkeypatch, "embedding", "same-dimension", unit="free")
    alternative.model_id = model.id
    document = index_doc(db, library, old, "preserve failed indexing history")
    document_id, original_space = document.id, document.embedding_space
    document.status = DocumentStatus.FAILED
    failed = IngestionJob(document_id=document_id, phase="indexing", state=JobState.FAILED,
                          embedding_target=original_space, original_hash=document.content_hash,
                          original_revision=document.original_revision)
    db.add(failed)
    db.commit()
    failed_id, old_id = failed.id, old.id
    select_default(db, "embedding", model.id)
    delete_global(old_id, VersionInput(version=old.version), db=db, actor=None)
    assert db.scalar(select(SiteModelProvider.id).where(SiteModelProvider.id == old_id)) is None
    monkeypatch.setattr("app.knowledge.ingestion.jobs.dispatch_retried_job", lambda *_: None)

    def unexpected_post(*args, **kwargs):
        pytest.fail("已归档的固定空间不应发送请求或切换到同维替代线路")

    monkeypatch.setattr(httpx, "post", unexpected_post)
    retry = retry_job(failed_id, None, db, auth.Access(account_id, "fixture"))
    retry_id = retry.id
    assert retry.embedding_target == original_space
    with pytest.raises(HTTPException) as exc:
        pipeline._embed_document(db, document_id, retry_id)
    assert exc.value.status_code in (409, 503)
    assert db.get(IngestionJob, retry_id).state == JobState.FAILED
    assert db.get(IngestionJob, failed_id).embedding_target == original_space
    assert db.get(Document, document_id).embedding_space == original_space
    assert not db.scalars(select(UsageEvent.id).where(UsageEvent.account_id == account_id)).all()
