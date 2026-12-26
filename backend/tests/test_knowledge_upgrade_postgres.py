"""在独立 PostgreSQL 上验证费用确认与任务之间的原子边界。"""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.billing.credits import CreditError, ensure_account
from app.identity.auth import Access, create_user
from app.infra.config import Settings
from app.knowledge.ingestion import pipeline, recovery, upgrades
from app.knowledge.ingestion.embedding import EmbeddingConfigurationError, OpenAICompatibleEmbeddingProvider
from app.knowledge.schemas import UpgradeRequest
from app.models import (Document, DocumentStatus, IngestionJob, JobState, KnowledgeBase,
                        UsagePolicy, User)
from test_auth_postgres import auth_postgres
from test_retrieval import add_document


def test_concurrent_upgrade_rechecks_revision_balance_and_access(auth_postgres, monkeypatch):
    settings = Settings(embedding_base_url="https://mock.invalid", embedding_api_key="test", embedding_model="test")
    monkeypatch.setattr(upgrades, "OpenAICompatibleEmbeddingProvider", lambda: OpenAICompatibleEmbeddingProvider(settings))
    messages = []
    monkeypatch.setattr(upgrades.embed_document, "delay", lambda *args: messages.append(args))
    with Session(auth_postgres) as db:
        account = create_user(db, f"upgrade-{uuid4().hex}@example.com", "临时账号", "test-password-259")
        access = Access(account.id, "test")
        kb = KnowledgeBase(name="经济库", account_id=account.id, owner_id=account.id)
        db.add(kb)
        db.add(UsagePolicy(account_id=account.id, capability="embedding_tokens", unit="tokens",
                           unit_size=1000, credits_per_unit=1))
        db.flush()
        doc = add_document(db, kb, "needle")
        doc.search_mode = "economy"
        doc.original_revision = uuid4()
        doc.parsed_text = "needle"
        ensure_account(db, account.id).balance = 0
        db.commit()
        library_id, doc_id = kb.id, doc.id
        scope = UpgradeRequest(scope="library")
        def preview():
            return scope.model_copy(update={"confirmation": upgrades.upgrade(db, access, library_id, scope, None)["confirmation"]})

        stale = preview()
        doc.original_revision = uuid4()
        db.commit()
        with pytest.raises(HTTPException) as error:
            upgrades.upgrade(db, access, library_id, stale, None)
        assert error.value.status_code == 409
        db.rollback()
        confirmed = preview()
        with pytest.raises(CreditError):
            upgrades.upgrade(db, access, library_id, confirmed, None)
        db.rollback()
        assert not messages and kb.search_mode == "economy"
        ensure_account(db, account.id).balance = 100
        db.commit()

    barrier = Barrier(4)
    def submit(_):
        with Session(auth_postgres) as db:
            barrier.wait(timeout=10)
            return upgrades.upgrade(db, access, library_id, confirmed, None)["count"]

    with ThreadPoolExecutor(max_workers=4) as pool:
        assert sorted(pool.map(submit, range(4))) == [0, 0, 0, 1]
    assert len(messages) == 1
    job_id = UUID(messages[0][1])
    with Session(auth_postgres) as db:
        assert db.scalars(select(IngestionJob.id).where(IngestionJob.document_id == doc_id)).all() == [job_id]
        assert db.get(KnowledgeBase, library_id).search_mode == "smart"
        job = db.get(IngestionJob, job_id)
        job.state = JobState.RUNNING
        db.commit()
        recovery.recover_interrupted_ingestion(db)
        assert job.state == JobState.QUEUED and job.submission_pending
        db.get(User, access.user_id).is_suspended = True
        db.commit()
        with pytest.raises(EmbeddingConfigurationError, match="权限"):
            pipeline._embed_document(db, doc_id, job_id)
        assert db.get(IngestionJob, job_id).state == JobState.FAILED
        doc = db.get(Document, doc_id)
        assert doc.search_mode == "economy" and doc.status == DocumentStatus.READY
