from decimal import Decimal
from uuid import UUID

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.billing.credits import ensure_account
from app.knowledge import retrieval
from app.knowledge.ingestion import pipeline
from app.knowledge.ingestion.embedding import EmbeddingProviderError, OpenAICompatibleEmbeddingProvider
from app.knowledge.ingestion.embedding_space import endpoint_digest, space_key
from app.infra.config import Settings
from app.models import (BillingSnapshot, CatalogModel, DocumentStatus, IngestionJob, JobState,
                        ModelConnection, SearchModelSettings, SiteModelProvider, UsageEvent, UsagePolicy)
from test_retrieval import add_document, add_library, retrieval_client  # noqa: F401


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
        key=f"{capability}-{suffix}", model=f"upstream-{suffix}", enabled=True, supports_chat=False,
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


def test_managed_spaces_are_scoped_and_deduplicated_without_cross_space_distances(retrieval_client, monkeypatch):
    client, db = retrieval_client
    with_provider(monkeypatch)
    library = add_library(db)
    other = add_library(db)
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
    events = db.scalars(select(UsageEvent)).all()
    assert [(row.capability, row.units, row.credits) for row in events] == [("embedding", 7, Decimal("0.7"))]
    assert events[0].request_id == UUID(payload["trace"]["id"])
    assert {entry["status"] for entry in payload["trace"]["search_models"]["embedding"]} == {"complete", "unavailable"}


@pytest.mark.parametrize("mode", ["success", "invalid", "missing_usage", "free", "insufficient"])
def test_rerank_runs_after_scope_cap_and_preserves_fallback(retrieval_client, monkeypatch, mode):
    client, db = retrieval_client
    library = add_library(db)
    other = add_library(db)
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
    events = db.scalars(select(UsageEvent)).all()
    if mode in {"success", "free"}:
        assert [(row.capability, row.units, row.credits) for row in events] == [
            ("rerank", 1, Decimal(0) if mode == "free" else Decimal("0.1"))]
    else:
        assert events == []
    if mode == "missing_usage":
        snapshot = db.scalar(select(BillingSnapshot).where(BillingSnapshot.event_key == "rerank"))
        assert snapshot.status == "usage_missing"


def test_explicit_rebuild_preserves_legacy_until_atomic_success(retrieval_client, monkeypatch):
    client, db = retrieval_client
    with_provider(monkeypatch)
    library = add_library(db)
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

    def finish(url, **kwargs):
        assert url == "https://rebuild.invalid/v1/embeddings"
        assert db.get(type(document), document_id).status == DocumentStatus.READY
        assert db.get(type(chunk), chunk_id).embedding[0] == 1
        return httpx.Response(200, json={"data": [{"index": 0, "embedding": [0.1, 0.2, 0.3]}]})

    monkeypatch.setattr(httpx, "post", finish)
    pipeline._embed_document(db, document_id, retry_id)
    pipeline._embed_document(db, document_id, retry_id)
    doc = db.get(type(document), document_id)
    indexed = db.get(type(chunk), chunk_id)
    assert doc.status == DocumentStatus.READY and doc.embedding_space["type"] == "managed"
    assert indexed.embedding[0] == 1 and indexed.catalog_embedding.tolist() == pytest.approx([0.1, 0.2, 0.3])
    assert indexed.pending_embedding is None and doc.pending_embedding_space is None
    assert (indexed.char_start, indexed.char_end, indexed.text) == (0, len("needle keep citation location"),
                                                                     "needle keep citation location")
    assert [(row.capability, row.units, row.credits) for row in db.scalars(select(UsageEvent))] == [
        ("embedding", 1, Decimal("0.1"))]


def test_legacy_and_multiple_managed_spaces_use_independent_requests(retrieval_client, monkeypatch):
    client, db = retrieval_client
    library = add_library(db)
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
    events = db.scalars(select(UsageEvent)).all()
    assert len(events) == 2 and len({row.idempotency_key for row in events}) == 2
    assert all(row.units == 1 and row.request_id == UUID(payload["trace"]["id"]) for row in events)


def test_rebuild_switches_between_managed_dimensions(retrieval_client, monkeypatch):
    client, db = retrieval_client
    with_provider(monkeypatch)
    library = add_library(db)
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
    pipeline._embed_document(db, document_id, UUID(response.json()["id"]))
    document = db.get(type(document), document_id)
    assert document.embedding_space_key != original_key
    assert document.embedding_space["dimension"] == 4
    assert len(document.chunks[0].catalog_embedding) == 4
    assert db.scalar(select(UsageEvent)).credits == 0


@pytest.mark.parametrize("mode", ["unselected", "selected", "unavailable"])
def test_new_ingestion_uses_explicit_embedding_default_or_legacy(retrieval_client, monkeypatch, mode):
    _, db = retrieval_client
    library = add_library(db)
    selected, mapping = configure(db, monkeypatch, "embedding", "selected", unit="requests")
    _, alternative = configure(db, monkeypatch, "embedding", "higher-priority", unit="requests")
    alternative.priority = 100
    mapping.enabled = mode != "unavailable"
    select_default(db, "embedding", None if mode == "unselected" else selected.id)
    selected_id = selected.id
    pending = add_document(db, library, "new content", status=DocumentStatus.QUEUED)
    document_id, account_id = pending.id, library.account_id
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
        assert db.scalars(select(UsageEvent).where(UsageEvent.account_id == account_id)).all() == []
        return

    pipeline._embed_document(db, document_id, job_id)
    indexed = db.get(type(pending), document_id)
    assert indexed.status == DocumentStatus.READY
    events = db.scalars(select(UsageEvent).where(UsageEvent.account_id == account_id)).all()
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


def test_rerank_default_never_falls_back_to_another_standard_model(retrieval_client, monkeypatch):
    client, db = retrieval_client
    library = add_library(db)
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

    def search():
        response = client.post(f"/knowledge-bases/{library.id}/retrieval", json={"query": "needle"})
        assert response.status_code == 200, response.text
        payload = response.json()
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
    assert [row.capability for row in db.scalars(select(UsageEvent))] == ["rerank", "rerank"]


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
def test_rerank_only_switches_after_a_definite_non_execution(retrieval_client, monkeypatch, failure, backup, attempt_status):
    client, db = retrieval_client
    library = add_library(db)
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
    snapshot = db.scalar(select(BillingSnapshot).where(BillingSnapshot.event_key == "rerank"))
    receipts = snapshot.context["rerank_attempts"]
    assert [(row["mapping_id"], row["status"]) for row in receipts] == [(str(primary_mapping_id), attempt_status)] + (
        [(str(secondary_mapping_id), "complete")] if succeeds else [])
    events = db.scalars(select(UsageEvent)).all()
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
