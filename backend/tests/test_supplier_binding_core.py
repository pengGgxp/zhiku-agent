import os
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from threading import Barrier
from uuid import UUID, uuid4

import pytest
from sqlalchemy import create_engine, func, select, text
from sqlalchemy.engine import make_url

from app.infra.db import Base, sessionmaker
from app.models import CatalogModel, ModelBillingSettings, ModelConnection, SiteModelProvider, User
from app.model_catalog import connections
from app.model_catalog.shared_providers import SiteProviderInput, create_global
from test_shared_providers import setup_site, standard_model
from test_supplier_sync import _apply, _connection, _preview, accounts


@pytest.mark.parametrize("prefix", ["model-mappings", "llm-providers"])
def test_binding_only_existing_uuid_and_immutable_alias_after_archive(accounts, monkeypatch, prefix):
    client, db, _ = setup_site(accounts, monkeypatch)
    first, other = _connection(client), _connection(client)
    standard, conflicting = standard_model(db, "First"), standard_model(db, "Second")
    path = f"/site/admin/{prefix}"
    body = {"name": "Label", "model": "  vendor/physical-id  ", "connection_id": first["id"],
            "connection_version": first["version"], "model_id": standard}
    assert client.post(path, json={**body, "model_id": None}).status_code == 422
    assert client.post(path, json={**body, "model_id": str(uuid4())}).status_code == 404
    created = client.post(path, json=body)
    assert created.status_code == 201, created.text
    row = created.json()
    assert row["model"] == "vendor/physical-id" and row["model_id"] == standard
    assert row["model_key"] == db.get(CatalogModel, UUID(standard)).model_key
    repeated = client.post(path, json={**body, "name": "Do not overwrite"})
    assert repeated.json()["id"] == row["id"] and repeated.json()["name"] == "Label"
    assert client.post(path, json={**body, "model_id": conflicting}).status_code == 409
    detail = f"{path}/{row['id']}"
    for changed in ({"model": "new-alias"}, {"model_id": conflicting}, {"connection_id": other["id"]}):
        response = client.put(detail, json={**body, **changed, "version": row["version"]})
        assert response.status_code == 409 and "不可更换" in response.json()["detail"]
    assert client.post(path, json={**body, "model_id": conflicting, "connection_id": other["id"]}).status_code == 201
    assert client.request("DELETE", detail, json={"version": row["version"]}).status_code == 204
    assert client.post(path, json={**body, "model_id": conflicting}).status_code == 409
    replacement = client.post(path, json=body)
    assert replacement.status_code == 201 and replacement.json()["id"] != row["id"]
    assert len(db.scalars(select(CatalogModel)).all()) == 2


def test_sync_and_legacy_batch_require_explicit_active_standard(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    conn = _connection(client)
    retired = db.get(CatalogModel, UUID(standard_model(db, "Retired")))
    retired.retired_at = datetime.now(timezone.utc)
    standard = standard_model(db, "Known")
    alias = "Known"
    monkeypatch.setattr(connections, "discover_models", lambda *_: [alias])
    preview = _preview(client, conn)
    assert preview["candidates"][0]["action"] == "match"
    change = {"upstream_model": alias, "action": "map"}
    assert _apply(client, conn, preview, {**change, "action": "add", "name": "Unexpected"}).status_code == 422
    for fields in ({}, {"model_id": str(retired.id)}, {"model_id": str(uuid4())}):
        result = _apply(client, conn, preview, {**change, **fields})
        assert result.json()["conflicts"] == [{"upstream_model": alias, "reason": "standard_model_required"}]
    batch = f"/site/admin/model-connections/{conn['id']}/models"
    response = client.post(batch, json={"connection_version": 1, "models": [{"name": alias, "model": alias,
        "connection_id": conn["id"], "connection_version": 1}]})
    assert response.status_code == 422
    assert db.scalars(select(SiteModelProvider)).all() == []
    assert len(db.scalars(select(CatalogModel)).all()) == 2
    result = _apply(client, conn, preview, {**change, "model_id": standard})
    assert result.status_code == 200 and result.json()["created"][0]["model_id"] == standard
    assert _apply(client, conn, preview, {**change, "model_id": standard}).status_code == 409
    assert len(db.scalars(select(SiteModelProvider)).all()) == 1


def test_line_parameter_inheritance_restriction_and_explicit_clear(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    conn = _connection(client)
    identifier = standard_model(db)
    model = db.get(CatalogModel, UUID(identifier))
    model.technical_parameters = {"context_window": 4096, "max_input_tokens": 2400, "max_output_tokens": 4096,
        "supports_tools": False, "input_modalities": ["image", "text"]}
    db.commit()
    limits = {"context_window": 5000, "max_input_tokens": 1200, "supports_tools": True, "input_modalities": ["text"]}
    body = {"name": "Line", "model": "alias", "connection_id": conn["id"], "connection_version": 1,
            "model_id": identifier, "technical_parameters": limits}
    route = "/site/admin/model-mappings"
    created = client.post(route, json=body)
    assert created.status_code == 201, created.text
    value = created.json()
    assert value["technical_parameters"] == limits
    assert value["effective_technical_parameters"] == {"context_window": 4096, "max_input_tokens": 1200,
        "max_output_tokens": 4096, "supports_tools": False, "input_modalities": ["text"]}
    detail = f"{route}/{value['id']}"
    updated = client.put(detail, json={k: v for k, v in {**body, "version": value["version"]}.items()
                                       if k != "technical_parameters"})
    assert updated.json()["technical_parameters"] == limits
    cleared = client.put(detail, json={**body, "version": updated.json()["version"], "technical_parameters": None})
    assert cleared.status_code == 200 and cleared.json()["technical_parameters"] == {}
    assert cleared.json()["effective_technical_parameters"] == model.technical_parameters


def test_postgres_concurrent_supplier_creates_return_one_mapping():
    configured = os.getenv("SUPPLIER_BINDING_TEST_DATABASE_URL")
    if configured is None and os.getenv("GITHUB_ACTIONS") == "true":
        configured = os.getenv("TEST_DATABASE_URL")
    if configured is None:
        pytest.skip("requires a disposable PostgreSQL with pgvector")
    url = make_url(configured)
    in_ci = os.getenv("GITHUB_ACTIONS") == "true" and configured == os.getenv("TEST_DATABASE_URL")
    if url.get_backend_name() != "postgresql" or not ((url.database or "").startswith("rag_auth_test_") or (
            in_ci and url.host == "127.0.0.1" and url.database == "rag")):
        pytest.fail("refusing non-test PostgreSQL")

    schema = f"supplier_binding_test_{uuid4().hex}"
    admin = create_engine(url)
    isolated = create_engine(url, connect_args={"options": f"-c search_path={schema}"})
    factory = sessionmaker(bind=isolated)
    try:
        with admin.begin() as conn:
            assert conn.scalar(text("SELECT 1 FROM pg_extension WHERE extname='vector'")) == 1
            conn.execute(text(f'CREATE SCHEMA "{schema}"'))
            conn.execute(text(f'SET LOCAL search_path TO "{schema}", public'))
            Base.metadata.create_all(conn, checkfirst=False)
        with factory.begin() as db:
            assert db.scalar(text("SELECT current_schema()")) == schema
            actor = User(email="supplier-concurrency@example.test", name="Admin")
            model = CatalogModel(name="Standard", capabilities=["chat"], prices={})
            connection = ModelConnection(name="Vendor", base_url="https://supplier.example/v1", encrypted_api_key="")
            db.add_all([actor, model, connection, ModelBillingSettings(id=1)])
            db.flush()
            actor_id = actor.id
            payload = SiteProviderInput(name="Line", model="same-alias", connection_id=connection.id,
                                        connection_version=connection.version, model_id=model.id)
        start = Barrier(2, timeout=5)

        def bind():
            with factory() as db:
                assert db.scalar(text("SHOW search_path")) == schema
                db.execute(text("SET LOCAL lock_timeout = '5s'"))
                actor = db.get(User, actor_id)
                start.wait()
                return create_global(payload, db, actor)["id"]

        with ThreadPoolExecutor(max_workers=2) as workers:
            results = list(workers.map(lambda _: bind(), range(2)))
        assert results[0] == results[1]
        with factory() as db:
            assert db.scalar(select(func.count()).select_from(CatalogModel)) == 1
            assert db.scalar(select(func.count()).select_from(SiteModelProvider)) == 1
    finally:
        isolated.dispose()
        with admin.begin() as conn:
            assert schema.startswith("supplier_binding_test_")
            conn.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
        admin.dispose()
