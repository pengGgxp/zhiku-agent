import secrets
from datetime import timedelta
from decimal import Decimal
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.billing.credits import ensure_account
from app.identity.auth import COOKIE, digest, now
from app.knowledge import retrieval
from app.knowledge.ingestion import pipeline
from app.knowledge.ingestion.embedding import EmbeddingProviderError, OpenAICompatibleEmbeddingProvider
from app.knowledge.ingestion.embedding_space import endpoint_digest, space_key
from app.infra.config import Settings
from app.models import (BillingSnapshot, CatalogModel, DocumentStatus, IngestionJob, JobState, KnowledgeBase,
                        LoginSession, ModelConnection, QueryTrace, SearchModelSettings, SiteModelProvider,
                        UsageEvent, UsagePolicy, User)
import test_retrieval
from test_retrieval import add_document, retrieval_client  # noqa: F401


@pytest.fixture
def isolated_retrieval_client(request, monkeypatch):
    account_id = uuid4()

    def authenticate(http, db):
        # 复用检索 fixture 的事务和真实会话，不复用共享库里的固定账号。
        user = User(id=account_id, email=f"retrieval-{account_id.hex}@example.com", name="Retrieval owner")
        db.add(user)
        db.flush()
        raw, csrf = secrets.token_urlsafe(48), secrets.token_urlsafe(32)
        db.add(LoginSession(token_hash=digest(raw), user_id=account_id, csrf_token=csrf,
                            expires_at=now() + timedelta(hours=1)))
        db.commit()
        http.cookies.set(COOKIE, raw)
        http.headers.update({"X-RAG-Request": "1", "X-CSRF-Token": csrf})
        return user

    monkeypatch.setattr(test_retrieval, "authenticate", authenticate)
    client, db = request.getfixturevalue("retrieval_client")
    settings = db.get(SearchModelSettings, 1, with_for_update=True)
    if settings is not None:
        # 提交只释放 SAVEPOINT；PostgreSQL 外层事务回滚时还原站点配置。
        settings.embedding_model_id = settings.rerank_model_id = None
        db.commit()
    return client, db, account_id


def add_library(db, account_id):
    library = KnowledgeBase(account_id=account_id, owner_id=account_id, name="Unified retrieval test")
    db.add(library)
    db.commit()
    return library


def trace_id(db, library, payload):
    identifier = UUID(payload["trace"]["id"])
    assert db.scalar(select(QueryTrace.id).where(QueryTrace.id == identifier,
        QueryTrace.owner_id == library.account_id, QueryTrace.knowledge_base_id == library.id)) == identifier
    return identifier


def usage_events(db, account_id, *request_ids):
    return db.scalars(select(UsageEvent).where(UsageEvent.account_id == account_id,
        UsageEvent.request_id.in_(request_ids))).all()


def rerank_snapshot(db, account_id, request_id):
    return db.scalars(select(BillingSnapshot).where(BillingSnapshot.account_id == account_id,
        BillingSnapshot.request_id == request_id, BillingSnapshot.event_key == "rerank")).one()


def configure(db, monkeypatch, capability, suffix="main", *, unit=None, dimension=3):
    from app.model_catalog import providers

    monkeypatch.setattr(providers, "_decrypt_api_key", lambda value: value)
    unit = unit or ("tokens" if capability == "embedding" else "requests")
    model = CatalogModel(name=f"{capability}-{suffix}", capabilities=[capability],
                         prices={capability: {"unit": unit, "unit_size": 1,
                                              "credits_per_unit": "0" if unit == "free" else "0.1", "enabled": True}})
    connection = ModelConnection(name=suffix, base_url=f"https://{suffix}.invalid/v1", encrypted_api_key="test",
        api_protocol="openai_embeddings" if capability == "embedding" else "openai_rerank")
    db.add_all([model, connection])
    db.flush()
    mapping = SiteModelProvider(connection_id=connection.id, model_id=model.id, name=suffix,
        key=f"{capability}-{suffix}-{uuid4().hex}", model=f"upstream-{suffix}", enabled=True, supports_chat=False,
        capabilities=[capability], embedding_dimension=dimension, embedding_revision="v1")
    db.add(mapping)
    db.commit()
    return model, mapping


def select_default(db, capability, model_id):
    settings = db.get(SearchModelSettings, 1)
    if settings is None:
        settings = SearchModelSettings(id=1)
        db.add(settings)
    setattr(settings, f"{capability}_model_id", model_id)
    db.commit()


def index_doc(db, library, mapping, text):
    document = add_document(db, library, text)
    connection = db.get(ModelConnection, mapping.connection_id)
    descriptor = {"type": "managed", "model_id": str(mapping.model_id), "mapping_id": str(mapping.id),
                  "connection_id": str(connection.id), "upstream_model": mapping.model,
                  "protocol": connection.api_protocol, "dimension": mapping.embedding_dimension,
                  "revision": mapping.embedding_revision, "endpoint_digest": endpoint_digest(connection.base_url)}
    document.embedding_space = descriptor
    document.embedding_space_key = space_key(descriptor)
    document.chunks[0].catalog_embedding = [1] + [0] * (mapping.embedding_dimension - 1)
    db.commit()
    return document


def with_provider(monkeypatch):
    for module in (pipeline, retrieval):
        monkeypatch.setattr(module, "OpenAICompatibleEmbeddingProvider", OpenAICompatibleEmbeddingProvider)


def test_platform_skips_incompatible_inherited_protocol(isolated_retrieval_client, monkeypatch):
    from app.model_catalog.routing import resolve_candidates

    _, db, account_id = isolated_retrieval_client
    model, rank = configure(db, monkeypatch, "rerank")
    db.get(ModelConnection, rank.connection_id).api_protocol = "openai_embeddings"
    db.commit()
    with pytest.raises(HTTPException) as error:
        resolve_candidates(db, account_id=account_id, capability="rerank", model_id=model.id, platform=True)
    assert error.value.status_code == 503


def test_bailian_indexes_recalls_and_reorders(isolated_retrieval_client, monkeypatch):
    client, db, account_id = isolated_retrieval_client
    with_provider(monkeypatch)
    library = add_library(db, account_id)
    embedding, vector = configure(db, monkeypatch, "embedding", "shared", dimension=768)
    rerank, rank = configure(db, monkeypatch, "rerank", "rank", unit="tokens")
    connection = db.get(ModelConnection, vector.connection_id)
    connection.base_url = "https://shared.invalid/compatible-mode/v1"
    rank.connection_id = connection.id
    vector.model, rank.model = "tongyi-embedding-vision-flash", "qwen3-vl-rerank"
    vector.embedding_protocol, rank.rerank_protocol = "bailian_embeddings", "bailian_rerank"
    select_default(db, "embedding", embedding.id)
    select_default(db, "rerank", rerank.id)
    library_id, vector_name, rank_name = library.id, vector.model, rank.model
    calls = []

    def post(url, json, **kwargs):
        calls.append(json["model"])
        if json["model"] == vector_name:
            assert url == "https://shared.invalid/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding"
            assert json["parameters"] == {"dimension": 768}
            text = json["input"]["contents"][0]["text"]
            values = [0.8, 0.6] if text == "second" else [1, 0]
            return httpx.Response(200, json={"output": {"embeddings": [{"index": 0, "embedding": values + [0] * 766}]},
                                             "usage": {"total_tokens": 7}})
        assert url == "https://shared.invalid/api/v1/services/rerank/text-rerank/text-rerank"
        assert json["input"] == {"query": "unrelated", "documents": ["first", "second"]}
        assert json["parameters"]["top_n"] == 2
        return httpx.Response(200, json={"output": {"results": [
            {"index": 0, "relevance_score": 0.1}, {"index": 1, "relevance_score": 0.9}]}, "usage": {"total_tokens": 9}})

    monkeypatch.setattr(httpx, "post", post)
    for text in ("first", "second"):
        library = db.get(KnowledgeBase, library_id)
        pending = add_document(db, library, text, status=DocumentStatus.QUEUED)
        job = IngestionJob(document_id=pending.id, original_revision=pending.original_revision,
                           original_hash=pending.content_hash, phase="indexing")
        db.add(job)
        db.commit()
        document_id, job_id = pending.id, job.id
        pipeline._embed_document(db, document_id, job_id)
        pending = db.get(type(pending), document_id)
        assert pending.embedding_space["protocol"] == "bailian_embeddings"
        assert len(pending.chunks[0].catalog_embedding) == 768
        assert usage_events(db, account_id, job_id)[0].units == 7
    library = db.get(KnowledgeBase, library_id)
    response = client.post(f"/knowledge-bases/{library_id}/retrieval", json={"query": "unrelated"})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert calls == [vector_name] * 3 + [rank_name]
    assert payload["results"][0]["chunk"]["document_id"] == str(document_id)
    assert payload["trace"]["search_models"]["rerank"]["status"] == "complete"
    events = usage_events(db, account_id, trace_id(db, library, payload))
    assert sorted((row.capability, row.units) for row in events) == [("embedding", 7), ("rerank", 9)]


def test_managed_spaces_are_scoped_and_deduplicated_without_cross_space_distances(isolated_retrieval_client, monkeypatch):
    client, db, account_id = isolated_retrieval_client
    with_provider(monkeypatch)
    library = add_library(db, account_id)
    other = add_library(db, account_id)
    model, mapping = configure(db, monkeypatch, "embedding", "one")
    _, outside_mapping = configure(db, monkeypatch, "embedding", "outside")
    first = index_doc(db, library, mapping, "first semantic match")
    second = index_doc(db, library, mapping, "second semantic match")
    incompatible = index_doc(db, library, mapping, "old revision semantic match")
    changed = {**incompatible.embedding_space, "revision": "obsolete"}
    incompatible.embedding_space = changed
    incompatible.embedding_space_key = space_key(changed)
    # 同维但其它知识库、删除状态及历史版本的模型不应调用供应商。
    outside = index_doc(db, other, outside_mapping, "outside candidate")
    deleted = index_doc(db, library, outside_mapping, "deleted candidate")
    deleted.status = DocumentStatus.DELETED
    historical = index_doc(db, library, outside_mapping, "historical candidate")
    historical.is_active = False
    db.commit()
    requests = []

    def fake_post(url, **kwargs):
        requests.append((url, kwargs["json"]))
        return httpx.Response(200, json={"data": [{"index": 0, "embedding": [1, 0, 0]}],
                                         "usage": {"prompt_tokens": 7}})

    monkeypatch.setattr(httpx, "post", fake_post)
    response = client.post(f"/knowledge-bases/{library.id}/retrieval", json={"query": "unrelated",
        "document_ids": [str(row.id) for row in (first, second, incompatible, outside, deleted, historical)]})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert {row["chunk"]["document_id"] for row in payload["results"]} == {str(first.id), str(second.id)}
    assert requests == [("https://one.invalid/v1/embeddings", {"model": "upstream-one", "input": ["unrelated"]})]
    request_id = trace_id(db, library, payload)
    events = usage_events(db, account_id, request_id)
    assert [(row.capability, row.units, row.credits) for row in events] == [("embedding", 7, Decimal("0.7"))]
    assert events[0].request_id == UUID(payload["trace"]["id"])
    assert {entry["status"] for entry in payload["trace"]["search_models"]["embedding"]} == {"complete", "unavailable"}


@pytest.mark.parametrize("mode", ["success", "invalid", "missing_usage", "free", "insufficient"])
def test_rerank_runs_after_scope_cap_and_preserves_fallback(isolated_retrieval_client, monkeypatch, mode):
    client, db, account_id = isolated_retrieval_client
    library = add_library(db, account_id)
    other = add_library(db, account_id)
    for index in range(42):
        add_document(db, library, f"needle sample {index}")
    add_document(db, other, "needle OUTSIDE")
    add_document(db, library, "needle DELETED", status=DocumentStatus.DELETED)
    historical = add_document(db, library, "needle HISTORY")
    historical.is_active = False
    db.commit()
    baseline = client.post(f"/knowledge-bases/{library.id}/retrieval", json={"query": "needle"}).json()
    model, _ = configure(db, monkeypatch, "rerank", "ranker", unit={"missing_usage": "tokens", "free": "free"}.get(mode))
    select_default(db, "rerank", model.id)
    if mode == "insufficient":
        account = ensure_account(db, library.account_id)
        account.balance = Decimal(0)
        db.commit()
    requests = []

    def fake_post(url, json, **kwargs):
        requests.append(url)
        assert len(json["documents"]) == json["top_n"] == 40
        assert all(marker not in " ".join(json["documents"]) for marker in ("OUTSIDE", "DELETED", "HISTORY"))
        return httpx.Response(200, json={"results": [{"index": 99 if mode == "invalid" else 39,
                                                     "relevance_score": 0.95}]})

    monkeypatch.setattr(httpx, "post", fake_post)
    response = client.post(f"/knowledge-bases/{library.id}/retrieval", json={"query": "needle"})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert requests == ([] if mode == "insufficient" else ["https://ranker.invalid/v1/rerank"])
    if mode in {"invalid", "insufficient"}:
        assert [row["chunk"]["id"] for row in payload["results"]] == [row["chunk"]["id"] for row in baseline["results"]]
        assert payload["trace"]["search_models"]["rerank"]["status"] == "unavailable"
    else:
        assert payload["trace"]["results"][0]["fused_rank"] == 40
        assert payload["trace"]["results"][0]["rerank_score"] == 0.95
        assert payload["results"][0]["score"] >= payload["results"][1]["score"]
    request_id = trace_id(db, library, payload)
    assert usage_events(db, account_id, trace_id(db, library, baseline)) == []
    events = usage_events(db, account_id, request_id)
    if mode in {"success", "free"}:
        assert [(row.capability, row.units, row.credits) for row in events] == [
            ("rerank", 1, Decimal(0) if mode == "free" else Decimal("0.1"))]
    else:
        assert events == []
    if mode == "missing_usage":
        snapshot = rerank_snapshot(db, account_id, request_id)
        assert snapshot.status == "usage_missing"


@pytest.mark.parametrize("case", ["claimed", "resume", "replaced", "deleted", "uncertain"])
def test_interrupted_rebuild_respects_claim_and_revision(isolated_retrieval_client, monkeypatch, case):
    from contextlib import nullcontext
    from uuid import uuid4
    from app.knowledge.ingestion import recovery

    _, db, account_id = isolated_retrieval_client
    document = add_document(db, add_library(db, account_id), "preserve ready index")
    document.original_revision = uuid4()
    db.flush()
    job = IngestionJob(document_id=document.id, state=JobState.RUNNING, phase="indexing",
                       original_hash=document.content_hash, original_revision=document.original_revision,
                       embedding_rebuild=True, embedding_submitting=case == "uncertain", submission_pending=False)
    db.add(job)
    db.flush()
    if case == "replaced":
        document.original_revision = uuid4()
    elif case == "deleted":
        document.status = DocumentStatus.DELETED
    db.commit()
    monkeypatch.setattr(recovery, "worker_claim", lambda *_: nullcontext(case != "claimed"))
    recovery.recover_interrupted_ingestion(db)
    recovery.recover_interrupted_ingestion(db)
    assert job.state == {"claimed": JobState.RUNNING, "resume": JobState.QUEUED,
                         "uncertain": JobState.FAILED}.get(case, JobState.CANCELLED)
    assert job.submission_pending == (case == "resume")
    assert document.status == (DocumentStatus.DELETED if case == "deleted" else DocumentStatus.READY)
    if case == "uncertain":
        assert job.failure["code"] == "needs_reconciliation"


def test_reindex_failed_commit_never_publishes(isolated_retrieval_client, monkeypatch):
    client, db, account_id = isolated_retrieval_client
    document = add_document(db, add_library(db, account_id), "not committed")
    db.commit()
    identifier = document.id
    deliveries = []

    def fail_commit():
        raise RuntimeError("提交失败")

    monkeypatch.setattr(db, "commit", fail_commit)
    monkeypatch.setattr("app.knowledge.routes.embed_document.delay", lambda *args: deliveries.append(args))
    response = client.post(f"/documents/{identifier}/reindex")
    db.rollback()
    assert response.status_code == 500
    assert not deliveries
    assert db.scalar(select(IngestionJob.id).where(IngestionJob.document_id == identifier)) is None


def test_reindex_lost_publish_ack_reuses_queued_job(isolated_retrieval_client, monkeypatch):
    from sqlalchemy.orm import Session
    from app.knowledge.ingestion import uploads

    client, db, account_id = isolated_retrieval_client
    document = add_document(db, add_library(db, account_id), "keep existing index")
    db.commit()
    deliveries = []

    def lose_ack(*args):
        deliveries.append(args)
        raise OSError("发布确认丢失")

    monkeypatch.setattr("app.knowledge.routes.embed_document.delay", lose_ack)
    monkeypatch.setattr(uploads, "SessionLocal", lambda: Session(db.get_bind()))
    response = client.post(f"/documents/{document.id}/reindex")
    assert response.status_code == 202, response.text
    identifier = response.json()["id"]
    job = db.get(IngestionJob, UUID(identifier))
    assert job.state == JobState.QUEUED and job.submission_pending
    assert client.post(f"/documents/{document.id}/reindex").status_code == 409
    uploads.recover_uploads()
    monkeypatch.setattr("app.knowledge.routes.embed_document.delay", lambda *args: deliveries.append(args))
    uploads.recover_uploads()
    assert deliveries == [(str(document.id), identifier)] * 3


def test_explicit_rebuild_preserves_legacy_until_atomic_success(isolated_retrieval_client, monkeypatch):
    client, db, account_id = isolated_retrieval_client
    with_provider(monkeypatch)
    library = add_library(db, account_id)
    document = add_document(db, library, "needle keep citation location")
    chunk = document.chunks[0]
    chunk.embedding = [1] + [0] * 1023
    db.commit()
    document_id, chunk_id = document.id, chunk.id
    model, _ = configure(db, monkeypatch, "embedding", "rebuild", unit="requests")
    select_default(db, "embedding", model.id)
    monkeypatch.setattr("app.knowledge.routes.embed_document.delay", lambda *_: None)
    response = client.post(f"/documents/{document_id}/reindex")
    assert response.status_code == 202, response.text
    job_id = UUID(response.json()["id"])
    assert client.post(f"/documents/{document_id}/reindex").status_code == 409
    assert db.get(IngestionJob, job_id).embedding_rebuild

    def refuse(url, **kwargs):
        assert db.get(type(document), document_id).status == DocumentStatus.READY
        assert db.get(type(chunk), chunk_id).embedding[0] == 1
        return httpx.Response(400)

    monkeypatch.setattr(httpx, "post", refuse)
    with pytest.raises(EmbeddingProviderError):
        pipeline._embed_document(db, document_id, job_id)
    assert db.get(type(document), document_id).embedding_space_key is None
    assert db.get(IngestionJob, job_id).state == JobState.FAILED
    assert db.get(type(chunk), chunk_id).embedding[0] == 1
    monkeypatch.setattr("app.knowledge.ingestion.jobs.dispatch_retried_job", lambda *_: None)
    retry = client.post(f"/jobs/{job_id}/retry")
    assert retry.status_code == 202, retry.text
    assert retry.json()["phase"] == "indexing"
    retry_id = UUID(retry.json()["id"])
    replacement, _ = configure(db, monkeypatch, "embedding", "other-rebuild", unit="requests")
    select_default(db, "embedding", replacement.id)

    calls = []

    def finish(url, **kwargs):
        calls.append(url)
        assert url == "https://rebuild.invalid/v1/embeddings"
        assert db.get(type(document), document_id).status == DocumentStatus.READY
        assert db.get(type(chunk), chunk_id).embedding[0] == 1
        return httpx.Response(200, json={"data": [{"index": 0, "embedding": [0.1, 0.2, 0.3]}]})

    monkeypatch.setattr(httpx, "post", finish)
    pipeline._embed_document(db, document_id, retry_id)
    pipeline._embed_document(db, document_id, retry_id)
    assert len(calls) == 1
    doc = db.get(type(document), document_id)
    indexed = db.get(type(chunk), chunk_id)
    assert doc.status == DocumentStatus.READY and doc.embedding_space["type"] == "managed"
    assert indexed.embedding[0] == 1 and indexed.catalog_embedding.tolist() == pytest.approx([0.1, 0.2, 0.3])
    assert indexed.pending_embedding is None and doc.pending_embedding_space is None
    assert (indexed.char_start, indexed.char_end, indexed.text) == (0, len("needle keep citation location"),
                                                                     "needle keep citation location")
    assert db.get(IngestionJob, retry_id).metering_id == job_id
    events = usage_events(db, account_id, job_id, retry_id)
    assert [(row.capability, row.units, row.credits) for row in events] == [
        ("embedding", 1, Decimal("0.1"))]
    assert events[0].request_id == job_id


def test_legacy_and_multiple_managed_spaces_use_independent_requests(isolated_retrieval_client, monkeypatch):
    client, db, account_id = isolated_retrieval_client
    library = add_library(db, account_id)
    _, first_mapping = configure(db, monkeypatch, "embedding", "space-one", unit="requests")
    _, second_mapping = configure(db, monkeypatch, "embedding", "space-two", unit="requests", dimension=4)
    new_default, _ = configure(db, monkeypatch, "embedding", "new-default", unit="requests")
    select_default(db, "embedding", new_default.id)
    first = index_doc(db, library, first_mapping, "managed one")
    second = index_doc(db, library, second_mapping, "managed two")
    legacy = add_document(db, library, "legacy source")
    legacy.chunks[0].embedding = [1] + [0] * 1023
    db.commit()
    settings = Settings(embedding_model="legacy", embedding_base_url="https://legacy.invalid/v1",
                        embedding_api_key="test")
    monkeypatch.setattr(retrieval, "OpenAICompatibleEmbeddingProvider",
        lambda quote=None: OpenAICompatibleEmbeddingProvider(settings, quote=quote))
    requests = []

    def fake_post(url, **kwargs):
        requests.append(url)
        dim = 1024 if "legacy" in url else 3 if "one" in url else 4
        return httpx.Response(200, json={"data": [{"index": 0, "embedding": [1] + [0] * (dim - 1)}]})

    monkeypatch.setattr(httpx, "post", fake_post)
    response = client.post(f"/knowledge-bases/{library.id}/retrieval", json={"query": "semantic"})
    assert response.status_code == 200, response.text
    payload = response.json()
    assert {row["chunk"]["document_id"] for row in payload["results"]} == {str(first.id), str(second.id), str(legacy.id)}
    assert sorted(requests) == [f"https://{name}.invalid/v1/embeddings" for name in ("legacy", "space-one", "space-two")]
    events = usage_events(db, account_id, trace_id(db, library, payload))
    assert len(events) == 2 and len({row.idempotency_key for row in events}) == 2
    assert all(row.units == 1 and row.request_id == UUID(payload["trace"]["id"]) for row in events)


def test_rebuild_switches_between_managed_dimensions(isolated_retrieval_client, monkeypatch):
    client, db, account_id = isolated_retrieval_client
    with_provider(monkeypatch)
    library = add_library(db, account_id)
    model, mapping = configure(db, monkeypatch, "embedding", "change-dimension", unit="free")
    select_default(db, "embedding", model.id)
    document = index_doc(db, library, mapping, "stable original content")
    document_id = document.id
    original_key = document.embedding_space_key
    mapping.embedding_dimension, mapping.embedding_revision = 4, "v2"
    db.commit()
    monkeypatch.setattr("app.knowledge.routes.embed_document.delay", lambda *_: None)
    response = client.post(f"/documents/{document_id}/reindex")
    assert response.status_code == 202, response.text

    def fake_post(url, **kwargs):
        assert db.get(type(document), document_id).embedding_space_key == original_key
        return httpx.Response(200, json={"data": [{"index": 0, "embedding": [1, 0, 0, 0]}]})

    monkeypatch.setattr(httpx, "post", fake_post)
    job_id = UUID(response.json()["id"])
    pipeline._embed_document(db, document_id, job_id)
    document = db.get(type(document), document_id)
    assert document.embedding_space_key != original_key
    assert document.embedding_space["dimension"] == 4
    assert len(document.chunks[0].catalog_embedding) == 4
    assert [row.credits for row in usage_events(db, account_id, job_id)] == [0]


@pytest.mark.parametrize("mode", ["unselected", "selected", "unavailable"])
def test_new_ingestion_uses_explicit_embedding_default_or_legacy(isolated_retrieval_client, monkeypatch, mode):
    _, db, account_id = isolated_retrieval_client
    library = add_library(db, account_id)
    selected, mapping = configure(db, monkeypatch, "embedding", "selected", unit="requests")
    _, alternative = configure(db, monkeypatch, "embedding", "higher-priority", unit="requests")
    alternative.priority = 100
    mapping.enabled = mode != "unavailable"
    select_default(db, "embedding", None if mode == "unselected" else selected.id)
    selected_id = selected.id
    pending = add_document(db, library, "new content", status=DocumentStatus.QUEUED)
    document_id = pending.id
    job = IngestionJob(document_id=document_id, original_revision=pending.original_revision,
                       original_hash=pending.content_hash, phase="indexing")
    db.add(job)
    db.add(UsagePolicy(account_id=account_id, capability="embedding_tokens", unit="tokens",
                       unit_size=1000, credits_per_unit=1))
    db.commit()
    job_id = job.id
    settings = Settings(embedding_model="legacy", embedding_base_url="https://legacy.invalid/v1",
                        embedding_api_key="test")
    monkeypatch.setattr(pipeline, "OpenAICompatibleEmbeddingProvider",
        lambda quote=None: OpenAICompatibleEmbeddingProvider(settings, quote=quote))
    requests = []

    def fake_post(url, **kwargs):
        requests.append(url)
        dim = 1024 if "legacy" in url else 3
        return httpx.Response(200, json={"data": [{"index": 0, "embedding": [1] + [0] * (dim - 1)}]})

    monkeypatch.setattr(httpx, "post", fake_post)
    if mode == "unavailable":
        with pytest.raises(HTTPException) as exc:
            pipeline._embed_document(db, document_id, job_id)
        assert exc.value.status_code == 503
        assert db.get(IngestionJob, job_id).state == JobState.FAILED
        assert requests == []
        assert usage_events(db, account_id, job_id) == []
        return

    pipeline._embed_document(db, document_id, job_id)
    indexed = db.get(type(pending), document_id)
    assert indexed.status == DocumentStatus.READY
    events = usage_events(db, account_id, job_id)
    if mode == "unselected":
        assert requests == ["https://legacy.invalid/v1/embeddings"]
        assert indexed.embedding_space["type"] == "legacy"
        assert len(indexed.chunks[0].embedding) == 1024 and indexed.chunks[0].catalog_embedding is None
        assert [(row.capability, row.units, row.credits) for row in events] == [
            ("embedding_tokens", len("new content"), Decimal("0.011"))]
    else:
        assert requests == ["https://selected.invalid/v1/embeddings"]
        assert indexed.embedding_space["model_id"] == str(selected_id)
        assert [(row.capability, row.units) for row in events] == [("embedding", 1)]


def test_rerank_default_never_falls_back_to_another_standard_model(isolated_retrieval_client, monkeypatch):
    client, db, account_id = isolated_retrieval_client
    library = add_library(db, account_id)
    add_document(db, library, "needle needle needle")
    add_document(db, library, "needle")
    selected, selected_mapping = configure(db, monkeypatch, "rerank", "selected")
    other, other_mapping = configure(db, monkeypatch, "rerank", "higher-priority")
    other_mapping.priority = 100
    db.commit()
    requests = []

    def fake_post(url, **kwargs):
        requests.append(url)
        return httpx.Response(200, json={"results": [{"index": 1, "relevance_score": 0.9}]})

    monkeypatch.setattr(httpx, "post", fake_post)

    request_ids = []

    def search():
        response = client.post(f"/knowledge-bases/{library.id}/retrieval", json={"query": "needle"})
        assert response.status_code == 200, response.text
        payload = response.json()
        request_ids.append(trace_id(db, library, payload))
        return ([row["chunk"]["id"] for row in payload["results"]],
                payload["trace"]["search_models"]["rerank"])

    original, diagnostic = search()
    assert diagnostic is None and requests == []
    select_default(db, "rerank", selected.id)
    assert search()[0] == original[::-1]
    selected_mapping.enabled = False
    db.commit()
    assert search() == (original, {"status": "unavailable"})
    select_default(db, "rerank", other.id)
    assert search()[0] == original[::-1]
    select_default(db, "rerank", None)
    assert search() == (original, None)
    assert requests == ["https://selected.invalid/v1/rerank", "https://higher-priority.invalid/v1/rerank"]
    events = usage_events(db, account_id, *request_ids)
    assert [row.capability for row in events] == ["rerank", "rerank"]
    assert {row.request_id for row in events} == {request_ids[1], request_ids[3]}


@pytest.mark.parametrize("failure,backup,attempt_status", [
    (429, "eligible", "not_executed"),
    (httpx.ConnectError, "eligible", "not_executed"),
    (httpx.ReadTimeout, "eligible", "outcome_unknown"),
    (202, "eligible", "outcome_unknown"),
    (503, "eligible", "outcome_unknown"),
    (403, "eligible", "rejected"),
    (429, "disabled", "not_executed"),
    (429, "different_sale", "not_executed"),
])
def test_rerank_only_switches_after_a_definite_non_execution(isolated_retrieval_client, monkeypatch, failure, backup, attempt_status):
    client, db, account_id = isolated_retrieval_client
    library = add_library(db, account_id)
    first = add_document(db, library, "needle needle needle")
    second = add_document(db, library, "needle")
    primary, primary_mapping = configure(db, monkeypatch, "rerank", "primary")
    _, secondary_mapping = configure(db, monkeypatch, "rerank", "secondary")
    secondary_mapping.model_id = primary.id
    secondary_mapping.enabled = backup != "disabled"
    if backup == "different_sale":
        secondary_mapping.legacy_prices = {"rerank": {"unit": "requests", "unit_size": 1, "credits_per_unit": "2"}}
    primary_mapping.priority = 200
    secondary_mapping.priority = 100
    primary_mapping.legacy_cost_prices = {"rerank": {"unit": "requests", "unit_size": 1, "credits_per_unit": "0.01"}}
    secondary_mapping.legacy_cost_prices = {"rerank": {"unit": "requests", "unit_size": 1, "credits_per_unit": "0.03"}}
    select_default(db, "rerank", primary.id)
    primary_id, primary_mapping_id, secondary_mapping_id = primary.id, primary_mapping.id, secondary_mapping.id
    original = [str(first.id), str(second.id)]
    called = []
    succeeds = attempt_status == "not_executed" and backup == "eligible"

    def fake_post(url, **kwargs):
        called.append((url, kwargs["json"]["model"]))
        if "primary" in url:
            if succeeds:
                # 首次请求之后调价，备用线路必须继续使用本次冻结的售价与成本。
                current = db.get(CatalogModel, primary_id)
                current.prices = {"rerank": {"unit": "requests", "unit_size": 1, "credits_per_unit": "4"}}
                current.version += 1
                mapping = db.get(SiteModelProvider, secondary_mapping_id)
                mapping.legacy_cost_prices = {"rerank": {"unit": "requests", "unit_size": 1, "credits_per_unit": "3"}}
                mapping.version += 1
                db.commit()
            if isinstance(failure, int):
                return httpx.Response(failure, json={"results": [{"index": 1, "relevance_score": 0.9}]})
            raise failure("测试供应商连接异常")
        return httpx.Response(200, json={"results": [{"index": 1, "relevance_score": 0.9}]})

    monkeypatch.setattr(httpx, "post", fake_post)
    response = client.post(f"/knowledge-bases/{library.id}/retrieval", json={"query": "needle"})
    assert response.status_code == 200, response.text
    result = response.json()
    assert [row["chunk"]["document_id"] for row in result["results"]] == (original[::-1] if succeeds else original)
    assert result["trace"]["search_models"]["rerank"] == {
        "model_id": str(primary_id), "candidate_count": 2, "status": "complete" if succeeds else "unavailable",
    }
    assert called == [("https://primary.invalid/v1/rerank", "upstream-primary")] + (
        [("https://secondary.invalid/v1/rerank", "upstream-secondary")] if succeeds else [])
    request_id = trace_id(db, library, result)
    snapshot = rerank_snapshot(db, account_id, request_id)
    receipts = snapshot.context["rerank_attempts"]
    assert [(row["mapping_id"], row["status"]) for row in receipts] == [(str(primary_mapping_id), attempt_status)] + (
        [(str(secondary_mapping_id), "complete")] if succeeds else [])
    events = usage_events(db, account_id, request_id)
    if succeeds:
        assert snapshot.status == "complete"
        assert len(events) == 1
        assert (events[0].capability, events[0].units, events[0].credits) == ("rerank", 1, Decimal("0.1"))
        price = events[0].policy_snapshot
        assert price["mapping_id"] == str(secondary_mapping_id)
        assert price["mapping_version"] == receipts[1]["mapping_version"]
        assert Decimal(price["cost_credits"]) == Decimal("0.03")
        assert Decimal(price["gross_margin_credits"]) == Decimal("0.07")
    else:
        assert snapshot.status == ("outcome_unknown" if attempt_status == "outcome_unknown" else "rejected")
        assert events == []


def test_economy_upgrade_and_scoped_billing(isolated_retrieval_client, monkeypatch):
    from app.models import CreditLedgerEntry, Document, EmbeddingStatus

    client, db, account_id = isolated_retrieval_client
    with_provider(monkeypatch)
    library = add_library(db, account_id)
    root = f"/knowledge-bases/{library.id}"
    docs = [add_document(db, library, text) for text in ("needle smart", "needle economy")]
    for doc in docs:
        doc.original_revision = uuid4()
        doc.search_mode = "economy"
        doc.parsed_text = doc.chunks[0].text
        doc.chunks[0].embedding_status = EmbeddingStatus.SKIPPED
    db.commit()
    first, second = [doc.id for doc in docs]
    chunk_id = docs[0].chunks[0].id
    for capability in ("embedding", "rerank"):
        model, _ = configure(db, monkeypatch, capability, f"economy-{capability}")
        select_default(db, capability, model.id)
    calls, queue = [], []
    monkeypatch.setattr("app.tasks.embed_document.delay", lambda *args: queue.append(args))

    def upstream(url, json, **kwargs):
        calls.append(json)
        if "documents" in json:
            assert json["documents"] == ["needle smart"]
            return httpx.Response(200, json={"results": [{"index": 0, "relevance_score": 1}]})
        if len(calls) == 1:
            return httpx.Response(400)
        return httpx.Response(200, json={"data": [{"index": 0, "embedding": [1, 0, 0]}],
                                         "usage": {"prompt_tokens": 3}})

    monkeypatch.setattr(httpx, "post", upstream)
    def ledger():
        return set(db.scalars(select(CreditLedgerEntry.id).where(CreditLedgerEntry.account_id == account_id)))

    initial = ledger()
    assert len(client.post(root + "/retrieval", json={"query": "needle"}).json()["results"]) == 2
    scope = {"scope": "documents", "document_ids": [str(first), str(first)]}
    def confirm():
        quote = client.post(root + "/upgrade", json=scope).json()
        assert quote["count"] == 1 and not quote["changes_default"]
        return {**scope, "confirmation": quote["confirmation"]}

    body = confirm()
    assert ledger() == initial and not queue and not calls
    assert client.post(root + "/upgrade", json=body).status_code == 200
    assert client.post(root + "/upgrade", json=body).json()["count"] == 0
    assert len(queue) == 1
    with pytest.raises(EmbeddingProviderError):
        pipeline._embed_document(db, first, UUID(queue[0][1]))
    assert db.get(Document, first).status == DocumentStatus.READY
    assert len(client.post(root + "/retrieval", json={"query": "needle"}).json()["results"]) == 2
    assert client.post(root + "/upgrade", json=confirm()).status_code == 200
    pipeline._embed_document(db, first, UUID(queue[1][1]))
    upgraded = db.get(Document, first)
    assert upgraded.search_mode == "smart" and upgraded.chunks[0].id == chunk_id
    assert db.get(KnowledgeBase, upgraded.knowledge_base_id).search_mode == "economy"
    assert [call["input"] for call in calls] == [["needle smart"], ["needle smart"]]
    before = ledger()
    response = client.post(root + "/retrieval", json={"query": "needle", "document_ids": [str(second)]}).json()
    assert len(response["results"]) == 1 and response["trace"]["retrieval_mode"] == "bm25"
    assert ledger() == before and len(calls) == 2
    mixed = client.post(root + "/retrieval", json={"query": "needle"}).json()
    assert len(calls) == 4 and len(mixed["results"]) == 2
    assert {e.capability for e in usage_events(db, account_id, UUID(mixed["trace"]["id"]))} == {"embedding", "rerank"}
    semantic = client.post(root + "/retrieval", json={"query": "unrelated"}).json()
    assert [item["chunk"]["id"] for item in semantic["results"]] == [str(chunk_id)]
