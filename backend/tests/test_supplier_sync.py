from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.pool import StaticPool

from app import main
from app.identity import auth
from app.infra.db import Base, Session
from app.model_catalog import connections, supplier_sync
from app.models import CatalogModel, SiteAuditEvent, SiteModelProvider, UsageEvent
from test_shared_providers import setup_site


@pytest.fixture
def accounts(monkeypatch, legacy_skill_accounts):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    client = TestClient(main.app, headers={"X-RAG-Request": "1"})
    with Session(engine) as db:
        monkeypatch.setitem(main.app.dependency_overrides, main.get_db, lambda: db)
        monkeypatch.setattr(auth, "rate_limit", lambda *_args, **_kwargs: None)
        try:
            yield (client, None, None), db
        finally:
            client.close()
    engine.dispose()


def _connection(client):
    response = client.post("/site/admin/model-connections", json={
        "name": "Supplier", "api_protocol": "chat_completions",
        "base_url": "https://supplier.example/v1", "api_key": "secret"})
    assert response.status_code == 201, response.text
    return response.json()


def _catalog(db, name="Shared Model", capabilities=None):
    row = CatalogModel(name=name, capabilities=capabilities or ["chat", "embedding"], prices={}, cost_prices={})
    db.add(row)
    db.commit()
    return row


def _paths(connection):
    return f"/site/admin/model-connections/{connection['id']}/models/sync"


def _preview(client, connection):
    result = client.post(f"{_paths(connection)}/preview", json={"version": connection["version"]})
    assert result.status_code == 200, result.text
    return result.json()


def _apply(client, connection, preview, *selections):
    return client.post(f"{_paths(connection)}/apply", json={"version": connection["version"],
        "preview_token": preview["preview_token"], "selections": selections})


def test_supplier_sync_preview_is_read_only_and_matches_shared_model(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    connection = _connection(client)
    catalog = _catalog(db)
    calls = []
    monkeypatch.setattr(connections, "discover_models", lambda *args: calls.append(args) or ["Shared Model", "new-alias"])

    response = client.post(f"/site/admin/model-connections/{connection['id']}/models/sync/preview", json={"version": 1})
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["connection_version"] == 1
    assert [row["upstream_model"] for row in data["candidates"]] == ["Shared Model", "new-alias"]
    assert data["candidates"][0]["action"] == "match"
    assert data["candidates"][0]["matches"][0]["model_id"] == str(catalog.id)
    assert data["candidates"][1]["action"] == "unmatched"
    assert calls and calls[0][3] == "chat_completions"
    assert db.scalars(select(SiteModelProvider)).all() == []
    assert db.scalars(select(UsageEvent)).all() == []


def test_supplier_sync_apply_requires_explicit_selection_and_preserves_model_identity(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    connection = _connection(client)
    catalog = _catalog(db, capabilities=["chat", "embedding", "rerank"])
    monkeypatch.setattr(connections, "discover_models", lambda *args: ["upstream-v1"])
    snapshot = _preview(client, connection)
    response = _apply(client, connection, snapshot, {
        "upstream_model": "upstream-v1", "action": "map", "model_id": str(catalog.id),
        "capabilities": ["embedding"], "priority": 125})
    assert response.status_code == 200, response.text
    created = response.json()["created"][0]
    row = db.get(SiteModelProvider, UUID(created["mapping_id"]))
    assert created["model_id"] == str(catalog.id)
    assert row.model == "upstream-v1" and row.model_id == catalog.id
    assert row.enabled is False
    assert row.capabilities == ["embedding"] and row.priority == 125

    # 未给能力字段则保留现状；显式 null 恢复继承，不覆盖手工设置。
    row.name = "My configured name"
    row.key = "custom-key-kept"
    db.commit()
    selection = {"upstream_model": "upstream-v1", "action": "map", "model_id": str(catalog.id)}
    assert _apply(client, connection, snapshot, selection).status_code == 409
    response = _apply(client, connection, _preview(client, connection), selection)
    assert response.status_code == 200, response.text
    db.refresh(row)
    assert row.capabilities == ["embedding"]
    response = _apply(client, connection, _preview(client, connection), {**selection, "capabilities": None})
    assert response.status_code == 200, response.text
    db.refresh(row)
    assert row.capabilities is None
    assert row.name == "My configured name" and row.key == "custom-key-kept"
    assert row.enabled is False


def test_supplier_sync_never_guesses_ambiguous_identity_or_enables_and_checks_capability_subset(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    connection = _connection(client)
    first = _catalog(db, "canonical one", ["chat"])
    second = _catalog(db, "canonical two", ["chat"])
    for catalog in (first, second):
        other = _connection(client)
        db.add(SiteModelProvider(key=f"mapping-{uuid4().hex}", connection_id=UUID(other["id"]), model_id=catalog.id,
            model="same-alias", name=catalog.name, enabled=False))
        db.commit()
    monkeypatch.setattr(connections, "discover_models", lambda *args: ["same-alias"])
    preview = _preview(client, connection)
    candidate = preview["candidates"][0]
    assert candidate["action"] == "ambiguous" and candidate["model_id"] is None
    assert len(candidate["matches"]) == 2

    no_choice = _apply(client, connection, preview, {"upstream_model": "same-alias", "action": "map"})
    assert no_choice.status_code == 200 and no_choice.json()["conflicts"][0]["reason"] == "standard_model_required"
    invalid = _apply(client, connection, preview, {
        "upstream_model": "same-alias", "action": "map", "model_id": str(first.id), "capabilities": ["rerank"]})
    assert invalid.status_code == 422


def test_supplier_sync_rejects_capabilities_outside_standard_model(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    connection = _connection(client)
    catalog = _catalog(db, capabilities=["chat"])
    monkeypatch.setattr(connections, "discover_models", lambda *args: ["alias"])
    result = _apply(client, connection, _preview(client, connection), {
        "upstream_model": "alias", "action": "map", "model_id": str(catalog.id), "capabilities": ["rerank"]})
    assert result.status_code == 422
    assert db.scalars(select(SiteModelProvider)).all() == []


def test_cross_connection_alias_is_not_confirmed_and_cannot_hide_exact_conflict(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    connection, other = _connection(client), _connection(client)
    catalog = _catalog(db, "Another standard version", ["chat"])
    alias = "shared-upstream-id"
    db.add(SiteModelProvider(connection_id=UUID(other["id"]), catalog_model=catalog,
        name="Other version", model=alias, key="other-supplier-key", enabled=False))
    db.commit()
    monkeypatch.setattr(connections, "discover_models", lambda *args: [alias])

    candidate = _preview(client, connection)["candidates"][0]
    assert candidate["action"] == "ambiguous"
    assert candidate["model_id"] is None and candidate["confirmed_model_id"] is None
    assert [(match["model_id"], match["match"]) for match in candidate["matches"]] == [
        (str(catalog.id), "cross_connection_alias")]

    catalog.source_metadata = {"source_model_id": alias}
    db.commit()
    candidate = _preview(client, connection)["candidates"][0]
    assert candidate["action"] == "match" and candidate["model_id"] == str(catalog.id)
    assert candidate["confirmed_model_id"] is None and len(candidate["matches"]) == 1
    catalog.source_metadata = {}
    exact = _catalog(db, "Exact directory version", ["chat"])
    exact.source_metadata = {"canonical_model_id": alias}
    db.commit()
    preview = _preview(client, connection)
    candidate = preview["candidates"][0]
    assert candidate["action"] == "ambiguous"
    assert candidate["model_id"] is None and candidate["confirmed_model_id"] is None
    assert {match["model_id"]: match["match"] for match in candidate["matches"]} == {
        str(catalog.id): "cross_connection_alias", str(exact.id): "exact_name"}

    selection = {"upstream_model": alias, "action": "map"}
    result = _apply(client, connection, preview, selection)
    assert result.status_code == 200 and result.json()["conflicts"][0]["reason"] == "standard_model_required"
    result = _apply(client, connection, preview, {**selection, "model_id": str(exact.id)})
    assert result.status_code == 200 and result.json()["created"][0]["model_id"] == str(exact.id)

    preview = _preview(client, connection)
    candidate = preview["candidates"][0]
    assert candidate["action"] == "existing"
    assert candidate["model_id"] == candidate["confirmed_model_id"] == str(exact.id)
    assert [match["match"] for match in candidate["matches"]] == ["confirmed_alias", "cross_connection_alias"]
    result = _apply(client, connection, preview, {**selection, "model_id": str(catalog.id)})
    assert result.status_code == 200 and result.json()["conflicts"][0]["reason"] == "mapping_identity_conflict"


def test_sync_and_batch_match_preserve_zero_and_clear_cost_override(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    connection = _connection(client)
    catalog = _catalog(db, capabilities=["chat"])
    alias = "pricing-alias"
    monkeypatch.setattr(connections, "discover_models", lambda *args: [alias])
    selection = {"upstream_model": alias, "action": "map", "model_id": str(catalog.id)}

    response = _apply(client, connection, _preview(client, connection), {**selection, "multiplier_override": "1.25"})
    assert response.status_code == 200, response.text
    mapping = db.get(SiteModelProvider, UUID(response.json()["created"][0]["mapping_id"]))
    assert mapping.multiplier_override == Decimal("1.25")
    assert _apply(client, connection, _preview(client, connection), selection).status_code == 200
    db.refresh(mapping)
    assert mapping.multiplier_override == Decimal("1.25")

    for submitted, saved in (("0", Decimal(0)), (None, None)):
        preview = _preview(client, connection)
        response = client.post("/site/admin/model-mappings/batch-match", json={"connection_id": connection["id"],
            "version": connection["version"], "preview_token": preview["preview_token"],
            "selections": [{**selection, "multiplier_override": submitted}]})
        assert response.status_code == 200, response.text
        db.refresh(mapping)
        assert mapping.multiplier_override == saved
        readback = client.get(f"/site/admin/model-mappings/{mapping.id}").json()
        assert readback["multiplier_override"] == submitted
        assert readback["effective_multiplier"] == ("1" if submitted is None else "0")


def test_missing_upstream_mapping_can_only_be_ignored_or_disabled(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    connection = _connection(client)
    catalog = _catalog(db, capabilities=["chat"])
    mapping = SiteModelProvider(connection_id=UUID(connection["id"]), catalog_model=catalog,
        name="Custom name", model="missing", key="saved-key", enabled=True, multiplier_override=Decimal("0.42"))
    db.add(mapping)
    db.commit()
    monkeypatch.setattr(connections, "discover_models", lambda *args: [])
    selection = {"upstream_model": "missing", "action": "map", "enabled": False}
    preview = _preview(client, connection)
    assert preview["removals"] == [{"mapping_id": str(mapping.id), "upstream_model": "missing", "enabled": True}]
    ignored = _apply(client, connection, preview, {"upstream_model": "missing", "action": "ignore"})
    assert ignored.status_code == 200 and ignored.json()["ignored"] == ["missing"]
    for forbidden in ({"multiplier_override": None}, {"multiplier_override": "0"}, {"enabled": True}, {"name": "Replacement"}):
        result = _apply(client, connection, preview, {**selection, **forbidden})
        assert result.status_code == 200 and result.json()["conflicts"][0]["reason"] == "upstream_unavailable"
        db.refresh(mapping)
        assert mapping.enabled and mapping.multiplier_override == Decimal("0.42")
    result = _apply(client, connection, preview, selection)
    assert result.status_code == 200 and result.json()["updated"][0]["mapping_id"] == str(mapping.id)
    db.refresh(mapping)
    assert not mapping.enabled and mapping.name == "Custom name" and mapping.key == "saved-key"
    assert mapping.multiplier_override == Decimal("0.42")


def test_sync_does_not_reuse_archived_mapping_or_connection(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    connection = _connection(client)
    catalog = _catalog(db, "upstream", capabilities=["chat"])
    monkeypatch.setattr(connections, "discover_models", lambda *args: ["upstream"])
    selection = {"upstream_model": "upstream", "action": "map", "model_id": str(catalog.id)}
    created = _apply(client, connection, _preview(client, connection), selection)
    assert created.status_code == 200, created.text
    old_id = created.json()["created"][0]["mapping_id"]
    stale = _preview(client, connection)
    assert stale["candidates"][0]["mapping_id"] == old_id
    detail = f"/site/admin/model-mappings/{old_id}"
    assert client.request("DELETE", detail, json={"version": 1}).status_code == 204
    assert client.get(detail).status_code == 404
    assert _apply(client, connection, stale, selection).status_code == 409
    fresh = _preview(client, connection)
    assert fresh["candidates"][0]["mapping_id"] is None and fresh["removals"] == []
    assert all(match.get("mapping_id") != old_id for match in fresh["candidates"][0]["matches"])
    recreated = _apply(client, connection, fresh, selection)
    assert recreated.status_code == 200, recreated.text
    new_id = recreated.json()["created"][0]["mapping_id"]
    assert new_id != old_id
    assert client.request("DELETE", f"/site/admin/model-mappings/{new_id}", json={"version": 1}).status_code == 204
    endpoint = f"/site/admin/model-connections/{connection['id']}"
    assert client.request("DELETE", endpoint, json={"version": connection["version"]}).status_code == 204
    # 已归档连接不能发现或同步；同名连接仍可按原流程建立独立线路。
    monkeypatch.setattr(connections, "discover_models", lambda *_: pytest.fail("归档连接发起了上游请求"))
    response = client.post(f"{_paths(connection)}/preview", json={"version": connection["version"]})
    assert response.status_code == 404, response.text
    assert _apply(client, connection, fresh, selection).status_code == 404
    replacement = _connection(client)
    assert replacement["id"] != connection["id"] and replacement["name"] == connection["name"]


def test_search_protocols_save_probe_defaults_and_clear(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    connection = client.post("/site/admin/model-connections", json={
        "name": "共享检索", "api_protocol": "openai_embeddings",
        "base_url": "https://supplier.example/compatible-mode/v1", "api_key": "test"}).json()
    path = "/site/admin/model-mappings"
    defaults = "/site/admin/unified-models/search-defaults"
    selected = client.get(defaults).json()
    calls = []

    invalid = False

    @contextmanager
    def stream(method, url, json, **kwargs):
        calls.append(url)
        if "contents" in json["input"]:
            assert json["parameters"]["dimension"] == 768
            output = {"embeddings": [{"index": 0, "embedding": [0.1] * (767 if invalid else 768)}]}
        else:
            assert json["input"]["documents"] == ["Test"]
            output = {"results": [{"index": 0, "relevance_score": "bad" if invalid else 1}]}
        yield httpx.Response(200, json={"output": output})

    monkeypatch.setattr(httpx, "stream", stream)
    for capability, protocol in (("embedding", "bailian_embeddings"), ("rerank", "bailian_rerank")):
        catalog = _catalog(db, name=capability, capabilities=[capability])
        selected[f"{capability}_model_id"] = str(catalog.id)
        field = f"{capability}_protocol"
        payload = {"connection_id": connection["id"], "connection_version": 1, "model_id": str(catalog.id),
                   "model": capability, "name": capability, "enabled": True}
        response = client.post(path, json=payload)
        assert response.status_code == 422
        assert ("空间版本" if capability == "embedding" else "重排协议") in response.text
        if capability == "embedding":
            payload.update(embedding_dimension=768, embedding_revision="r1")
        payload[field] = protocol
        assert "价格" in client.post(path, json=payload).text
        catalog.prices = {capability: {"unit": "tokens", "unit_size": 1000, "credits_per_unit": "1", "enabled": True}}
        db.commit()
        saved = client.post(path, json=payload)
        assert saved.status_code == 201, saved.text
        row = saved.json()
        assert row["available"] and row[field] == row[f"effective_{field}"] == protocol
        target = f"{path}/{row['id']}"
        probe = {"request_id": str(uuid4()), "confirm_paid": True, "capability": capability,
                 "version": row["version"], "connection_version": 1}
        assert client.post(target + "/test", json=probe).json()["ok"]
        assert client.post(target + "/test", json=probe).json()["ok"]
        invalid = True
        probe["request_id"] = str(uuid4())
        for _ in range(2):
            assert client.post(target + "/test", json=probe).json()["error_code"] == "invalid_response"
        invalid = False
    assert calls == (["https://supplier.example/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding"] * 2
                     + ["https://supplier.example/api/v1/services/rerank/text-rerank/text-rerank"] * 2)
    result = client.put(defaults, json=selected)
    assert result.status_code == 200, result.text
    del payload[field]
    saved = client.put(target, json={**payload, "version": row["version"]}).json()
    assert saved[field] == "bailian_rerank"
    reset = client.put(target, json={**payload, "enabled": False, field: None, "version": saved["version"]}).json()
    assert reset[field] is None and reset["effective_rerank_protocol"] == "openai_embeddings"


def test_connection_test_is_read_only_and_paid_test_is_confirmed_and_deduplicated(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    connection = _connection(client)
    catalog = _catalog(db, capabilities=["chat"])
    mapping = SiteModelProvider(connection_id=UUID(connection["id"]), catalog_model=catalog,
        name="Draft", model="draft", key="draft-key", enabled=False)
    db.add(mapping)
    db.commit()
    network = []
    monkeypatch.setattr(connections, "discover_models", lambda *args: network.append("discovery") or ["draft"])
    monkeypatch.setattr(supplier_sync, "_model_probe", lambda *args: network.append("paid") or None)

    result = client.post(f"/site/admin/model-connections/{connection['id']}/test", json={"version": 1})
    assert result.status_code == 200 and result.json()["ok"] and network == ["discovery"]
    path = f"/site/admin/model-mappings/{mapping.id}/test"
    fields = {"version": 1, "connection_version": 1, "capability": "chat", "request_id": str(uuid4())}
    assert client.post(path, json=fields).status_code == 422 and network == ["discovery"]
    assert client.post(path, json={**fields, "confirm_paid": "true"}).status_code == 422
    confirmed = {**fields, "confirm_paid": True}
    first = client.post(path, json=confirmed)
    assert first.status_code == 200 and first.json()["ok"], first.text
    assert client.post(path, json=confirmed).json() == first.json()
    assert network == ["discovery", "paid"]
    audits = db.scalars(select(SiteAuditEvent).where(SiteAuditEvent.target_id == fields["request_id"])).all()
    assert {event.action for event in audits} == {"models.probe_started", "models.probe_finished"}


@pytest.mark.parametrize("recovered", [False, True])
def test_running_probe_blocks_archive_until_finished_or_stale(accounts, monkeypatch, recovered):
    client, db, _ = setup_site(accounts, monkeypatch)
    connection = _connection(client)
    catalog = _catalog(db, capabilities=["chat"])
    mapping = SiteModelProvider(connection_id=UUID(connection["id"]), catalog_model=catalog,
        name="Draft", model="draft", key="draft-key", enabled=False)
    db.add(mapping)
    db.commit()
    path = f"/site/admin/model-mappings/{mapping.id}"
    target = str(uuid4())
    details = {"resource_id": str(mapping.id)}
    started = SiteAuditEvent(action="models.probe_started", target_type="model_probe", target_id=target,
                             result="pending", details=details)
    db.add(started)
    db.add(SiteAuditEvent(action="models.probe_finished", target_type="model_probe", target_id=str(uuid4()),
                          details=details))
    db.commit()
    assert client.request("DELETE", path, json={"version": 1}).status_code == 409
    if recovered:
        started.created_at = datetime.now(timezone.utc) - timedelta(hours=1)
    else:
        db.add(SiteAuditEvent(action="models.probe_finished", target_type="model_probe", target_id=target,
                              details=details))
    db.commit()
    assert client.request("DELETE", path, json={"version": 1}).status_code == 204
    monkeypatch.setattr(supplier_sync, "_model_probe", lambda *_: pytest.fail("归档映射发起了付费测试"))
    response = client.post(f"{path}/test", json={"version": 2, "connection_version": 1,
                           "capability": "chat", "request_id": str(uuid4()), "confirm_paid": True})
    assert response.status_code == 404, response.text
