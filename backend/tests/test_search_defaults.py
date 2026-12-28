"""用隔离 PostgreSQL 验证站点检索默认值的权限、持久化和回滚。"""
import importlib.util
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from types import SimpleNamespace
from uuid import uuid4

from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi import FastAPI, Header
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.billing import unified_models
from app.identity import auth
from app.model_catalog import providers
from app.models import CatalogModel, ModelConnection, SearchModelSettings, SiteAuditEvent, SiteModelProvider, User
from test_auth_postgres import auth_postgres


URL = "/site/admin/unified-models/search-defaults"


@pytest.fixture
def search_site(auth_postgres, monkeypatch):
    engine = auth_postgres
    with Session(engine) as db:
        admin = User(email=f"{uuid4().hex}@example.com", name="管理员", is_site_admin=True)
        member = User(email=f"{uuid4().hex}@example.com", name="成员", is_site_admin=False)
        db.add_all([admin, member])
        db.commit()
        admin_id, member_id = admin.id, member.id
    app = FastAPI()
    app.include_router(unified_models.router)

    def get_db():
        with Session(engine, autoflush=False) as db:
            yield db

    def current_session(x_test_member: bool = Header(False)):
        return SimpleNamespace(user_id=member_id if x_test_member else admin_id)

    app.dependency_overrides[unified_models.get_db] = get_db
    app.dependency_overrides[auth.current_session] = current_session
    monkeypatch.setattr(providers, "_decrypt_api_key", lambda value: "test-key" if value == "ciphertext" else "")
    yield app, engine, admin_id
    with Session(engine) as db:
        row = db.get(SearchModelSettings, 1)
        if row:
            row.embedding_model_id = row.rerank_model_id = None
            row.version = 1
            db.commit()


def add_model(db, capability, *, connection_enabled=True, price=True, dimension=1024,
              protocol=None, key="ciphertext"):
    protocol = protocol or ("openai_embeddings" if capability == "embedding" else "openai_rerank")
    catalog = CatalogModel(name=f"{capability}-{uuid4()}", capabilities=[capability], prices={capability: {
        "unit": "requests", "unit_size": 1, "credits_per_unit": "1", "enabled": True}} if price else {})
    conn = ModelConnection(name="检索测试", base_url="https://example.invalid/v1", api_protocol=protocol,
                           encrypted_api_key=key, enabled=connection_enabled)
    db.add_all([catalog, conn])
    db.flush()
    mapping = SiteModelProvider(model_id=catalog.id, connection_id=conn.id,
        key=uuid4().hex, name="测试映射", model="upstream", enabled=True, published=False,
        supports_chat=False, embedding_revision="r1" if capability == "embedding" else None,
        embedding_dimension=dimension if capability == "embedding" else None)
    db.add(mapping)
    db.flush()
    return catalog.id, conn.id, mapping.id


@pytest.mark.parametrize("capability,protocol", [("embedding", "bailian_embeddings"), ("rerank", "bailian_rerank")])
def test_internal_search_lines_match_catalog_and_defaults(search_site, capability, protocol):
    app, engine, _ = search_site
    with Session(engine) as db:
        identifier, _, mapping = add_model(db, capability, protocol="chat_completions")
        missing, _, unpriced = add_model(db, capability, protocol="chat_completions", price=False)
        for line in (mapping, unpriced):
            setattr(db.get(SiteModelProvider, line), f"{capability}_protocol", protocol)
        db.commit()
    catalog = "/site/admin/unified-models"
    with TestClient(app) as client:
        page = client.get(catalog, params={"capability": capability, "limit": 200}).json()
        states = {item["id"]: item["readiness"]["capabilities"][0] for item in page["items"]}
        assert states[str(identifier)]["status"] == "ready"
        assert states[str(missing)]["reason"] == "pricing_unconfigured"
        line = client.get(f"{catalog}/{identifier}").json()["lines"][0]
        assert not line["published"] and line["capabilities"][0]["status"] == "ready"
        payload = {**client.get(URL).json(), f"{capability}_model_id": str(identifier)}
        assert client.put(URL, json=payload).status_code == 200
        assert client.get(URL).json() == {**payload, "version": 2}
    with Session(engine) as db:
        assert not db.get(SiteModelProvider, mapping).published


def test_defaults_admin_get_put_clear_and_audit(search_site):
    app, engine, admin = search_site
    with Session(engine) as db:
        embedding_id, conn_id, _ = add_model(db, "embedding")
        rerank_id, _, _ = add_model(db, "rerank")
        db.commit()
    null = {"embedding_model_id": None, "rerank_model_id": None, "version": 1}
    payload = {**null, "embedding_model_id": str(embedding_id)}
    with TestClient(app) as client:
        member = {"X-Test-Member": "true"}
        assert client.get(URL, headers=member).status_code == 403
        assert client.put(URL, json=payload, headers=member).status_code == 403
        assert client.get(URL).json() == null
        assert client.put(URL, json={"version": 1, "embedding_model_id": None}).status_code == 422
        selected = client.put(URL, json=payload)
        assert selected.status_code == 200, selected.text
        assert selected.json() == {**payload, "version": 2}
        assert client.put(URL, json=payload).status_code == 409
        assert client.get(f"/site/admin/unified-models/{embedding_id}").json()["id"] == str(embedding_id)
        # 暂时断线不会改变默认模型；仍可配置另一能力或单独清除。
        with Session(engine) as db:
            db.get(ModelConnection, conn_id).enabled = False
            db.commit()
        both = {**selected.json(), "rerank_model_id": str(rerank_id)}
        assert client.get(URL).json() == selected.json()
        assert client.put(URL, json=both).json() == {**both, "version": 3}
        remove = {**both, "embedding_model_id": None, "version": 3}
        assert client.put(URL, json=remove).json() == {**remove, "version": 4}
        assert client.put(URL, json={**remove, "version": 4}).json() == {**remove, "version": 4}
    with Session(engine) as db:
        row = db.get(SearchModelSettings, 1)
        assert row.rerank_model_id == rerank_id and row.embedding_model_id is None and row.version == 4
        events = db.scalars(select(SiteAuditEvent).where(
            SiteAuditEvent.actor_user_id == admin, SiteAuditEvent.action == "models.search_default_updated")).all()
        assert sorted(event.details["version"] for event in events) == [2, 3, 4]
        assert {event.details["model_id"] for event in events} == {str(embedding_id), str(rerank_id), None}


def test_defaults_reject_wrong_capability_mapping_id_and_invalid_routes_atomically(search_site):
    app, engine, _ = search_site
    with Session(engine) as db:
        embedding, _, mapping = add_model(db, "embedding")
        wrong, _, _ = add_model(db, "rerank")
        invalid = [add_model(db, "rerank", **kwargs)[0] for kwargs in (
            {"connection_enabled": False}, {"price": False}, {"protocol": "anthropic"}, {"key": "wrong"})]
        unknown_dimension, _, _ = add_model(db, "embedding", dimension=None)
        db.commit()
    with TestClient(app) as client:
        initial = client.get(URL).json()
        for model_id in (uuid4(), wrong, mapping, unknown_dimension):
            res = client.put(URL, json={**initial, "embedding_model_id": str(model_id)})
            assert res.status_code == 422, res.text
        for model_id in invalid:
            res = client.put(URL, json={**initial, "embedding_model_id": str(embedding), "rerank_model_id": str(model_id)})
            assert res.status_code == 422, res.text
        assert client.get(URL).json() == initial


def test_concurrent_first_save_has_one_winner(search_site):
    app, engine, _ = search_site
    with Session(engine) as db:
        first, _, _ = add_model(db, "embedding")
        second, _, _ = add_model(db, "embedding")
        db.execute(text("DELETE FROM search_model_settings WHERE id=1"))
        db.commit()
    gate = Barrier(2)

    def save(identifier):
        with TestClient(app) as client:
            view = client.get(URL).json()
            gate.wait(timeout=10)
            return client.put(URL, json={**view, "embedding_model_id": str(identifier)})

    with ThreadPoolExecutor(max_workers=2) as workers:
        responses = list(workers.map(save, [first, second]))
    assert sorted(res.status_code for res in responses) == [200, 409]
    winner = next(res.json() for res in responses if res.status_code == 200)
    with TestClient(app) as client:
        assert client.get(URL).json() == winner and winner["version"] == 2


def test_0090_keeps_existing_rows_and_guards_downgrade(auth_postgres):
    path = Path(__file__).parents[1] / "alembic/versions/0090_search_model_defaults.py"
    spec = importlib.util.spec_from_file_location("search_defaults_migration", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    with auth_postgres.connect() as db, db.begin():
        isolated = "defaults_migration_" + uuid4().hex
        db.execute(text(f"CREATE SCHEMA {isolated}"))
        db.execute(text(f"SET LOCAL search_path TO {isolated}, public"))
        db.execute(text("CREATE TABLE catalog_models(id uuid PRIMARY KEY)"))
        identifier = uuid4()
        db.execute(text("INSERT INTO catalog_models(id) VALUES (:id)"), {"id": identifier})
        with Operations.context(MigrationContext.configure(db)):
            module.upgrade()
            assert db.execute(text("SELECT * FROM search_model_settings")).one() == (1, None, None, 1)
            for invalid_sql in ("INSERT INTO search_model_settings (id) VALUES (2)",
                                "UPDATE search_model_settings SET rerank_model_id=gen_random_uuid()"):
                with pytest.raises(IntegrityError, match="constraint"), db.begin_nested():
                    db.execute(text(invalid_sql))
            db.execute(text("UPDATE search_model_settings SET rerank_model_id=:id"), {"id": identifier})
            with pytest.raises(RuntimeError, match="显式解除选择"):
                module.downgrade()
            assert db.scalar(text("SELECT rerank_model_id FROM search_model_settings")) == identifier
            db.execute(text("UPDATE search_model_settings SET rerank_model_id=NULL"))
            module.downgrade()
            assert db.scalar(text("SELECT id FROM catalog_models")) == identifier
        db.execute(text(f"DROP SCHEMA {isolated} CASCADE"))
