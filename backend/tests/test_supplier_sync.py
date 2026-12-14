from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app import main
from app.identity import auth
from app.infra.db import Base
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
    assert data["candidates"][0]["action"] == "add"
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
