"""验证归档默认不可见、同键重建和历史引用。"""
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, func, inspect, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import aliased

from app.infra.db import Base, Session, SessionLocal, sessionmaker
from app.models import CatalogModel, ModelConnection, SiteModelProvider, ThinkingTest, User


@pytest.fixture
def archive_db():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine, tables=[cls.__table__ for cls in (
        CatalogModel, ModelConnection, SiteModelProvider,
    )])
    try:
        yield engine
    finally:
        engine.dispose()


def seed(db):
    catalog = CatalogModel(name="Standard")
    connection = ModelConnection(name="Test supplier", base_url="https://example.test", encrypted_api_key="fake")
    db.add_all((catalog, connection))
    db.flush()
    mapping = SiteModelProvider(connection_id=connection.id, model_id=catalog.id, key="primary", model="upstream",
                                name="Mapping")
    db.add(mapping)
    db.flush()
    return catalog, connection, mapping


def test_archived_supplier_queries_and_identity_map(archive_db):
    assert issubclass(SessionLocal.class_, Session)
    factory = sessionmaker(bind=archive_db, expire_on_commit=False, autoflush=False)
    with factory() as db:
        catalog, connection, mapping = seed(db)
        cid, mid = connection.id, mapping.id
        db.commit()
        assert db.get(ModelConnection, {"id": cid}) is connection
        assert db.get(SiteModelProvider, (mid,)) is mapping

        connection.name = "Pending rename"
        assert db.get(ModelConnection, cid).name == "Pending rename"
        assert db.scalar(select(ModelConnection.__table__.c.name)) == "Test supplier"

        mapping.deleted_at = datetime.now(timezone.utc)
        assert db.get(SiteModelProvider, mid, populate_existing=True, with_for_update=True) is None
        assert db.get(SiteModelProvider, mid, execution_options={"include_deleted": True}) is mapping
        db.rollback()
        assert db.get(SiteModelProvider, mid) is mapping

        with Session(archive_db) as writer:
            for cls, identifier in ((ModelConnection, cid), (SiteModelProvider, mid)):
                writer.get(cls, identifier).deleted_at = datetime.now(timezone.utc)
            writer.commit()
        for cls, identifier in ((ModelConnection, cid), (SiteModelProvider, mid)):
            assert db.get(cls, identifier) is None
            assert db.get(cls, identifier, populate_existing=True, with_for_update=True) is None
            assert db.scalar(select(cls).where(cls.id == identifier)) is None
            assert db.query(cls).filter_by(id=identifier).first() is None
            archived = db.get(cls, identifier, execution_options={"include_deleted": True}, populate_existing=True)
            assert archived.deleted_at is not None
            assert db.get(cls, identifier) is None
        alias = aliased(SiteModelProvider)
        assert db.scalars(select(alias)).all() == []
        assert db.scalar(select(func.count()).select_from(SiteModelProvider)) == 0
        assert db.scalar(select(func.count()).select_from(SiteModelProvider.__table__)) == 1
        assert db.execute(select(CatalogModel.id, alias.id).outerjoin(alias, alias.model_id == CatalogModel.id)).all() == [
            (catalog.id, None),
        ]
        assert db.scalar(select(alias).execution_options(include_deleted=True)) is mapping
        assert db.get(CatalogModel, catalog.id) is catalog


def test_orm_metadata_allows_same_active_route_recreated_once(archive_db):
    with Session(archive_db) as db:
        _, _, original = seed(db)
        mapping_fields = dict(connection_id=original.connection_id, model_id=original.model_id, key=original.key,
                              model=original.model, name=original.name)
        for overrides in ({}, {"key": "different-key"}, {"model": "different-model"}):
            with pytest.raises(IntegrityError), db.begin_nested():
                db.add(SiteModelProvider(**(mapping_fields | overrides)))
                db.flush()
        original.deleted_at = datetime.now(timezone.utc)
        db.flush()
        replacement = SiteModelProvider(**mapping_fields)
        db.add(replacement)
        db.flush()
        assert replacement.id != original.id
        assert db.scalars(select(SiteModelProvider)).all() == [replacement]
        assert {row.id for row in db.scalars(select(SiteModelProvider).execution_options(include_deleted=True))} == {
            original.id, replacement.id,
        }


@pytest.fixture
def postgres_archive():
    raw_url = os.environ.get("AUTH_TEST_DATABASE_URL")
    if not raw_url:
        pytest.skip("需要显式配置一次性 PostgreSQL 测试数据库")
    url = make_url(raw_url)
    if (url.get_backend_name() != "postgresql" or url.host not in ("localhost", "127.0.0.1", "::1")
            or not (url.database or "").startswith("rag_auth_test_")):
        pytest.fail("拒绝在非本地或非测试 PostgreSQL 上运行迁移")
    name = f"rag_auth_test_archive_{uuid4().hex[:12]}"
    admin = create_engine(url.set(database="postgres"), isolation_level="AUTOCOMMIT")
    with admin.connect() as conn:
        conn.execute(text(f'CREATE DATABASE "{name}"'))
    url = url.set(database=name)
    engine = create_engine(url)
    dsn = url.render_as_string(hide_password=False)
    env = {**os.environ, "DATABASE_URL": dsn, "MIGRATION_DATABASE_URL": dsn}

    def migrate(action, revision, *, check=True):
        result = subprocess.run([sys.executable, "-m", "alembic", action, revision], env=env,
                                cwd=Path(__file__).resolve().parents[1], capture_output=True, timeout=90)
        if check:
            assert result.returncode == 0, result.stderr.decode("utf-8", errors="replace")
        return result

    try:
        yield engine, migrate
    finally:
        engine.dispose()
        with admin.connect() as conn:
            conn.execute(text(f'DROP DATABASE "{name}"'))
        admin.dispose()


def test_postgres_archive_upgrade_preserves_existing_lines_and_history(postgres_archive):
    engine, migrate = postgres_archive
    revision = "0091_supplier_archive"
    previous = "0090_search_model_defaults"
    migrate("upgrade", previous)
    cid, catalog_id, mid, uid, request_id = [uuid4() for _ in range(5)]
    with engine.begin() as conn:
        conn.execute(text("""INSERT INTO model_connections
            (id, name, platform, base_url, encrypted_api_key, timeout_seconds, enabled, version)
            VALUES (:id, 'Supplier', 'custom', 'https://example.test', 'fake', 60, true, 1)"""), {"id": cid})
        conn.execute(text("""INSERT INTO catalog_models (id, name, prices, version)
            VALUES (:id, 'Catalog', '{}', 1)"""), {"id": catalog_id})
        conn.execute(text("""INSERT INTO site_model_providers
            (id, connection_id, model_id, key, name, model, enabled, published, version)
            VALUES (:id, :connection, :catalog, 'primary', 'Mapping', 'upstream', true, true, 2)"""),
                     {"id": mid, "connection": cid, "catalog": catalog_id})
    migrate("upgrade", revision)
    migrate("downgrade", previous)
    assert "deleted_at" not in {col["name"] for col in inspect(engine).get_columns("site_model_providers")}
    migrate("upgrade", revision)

    with Session(engine) as db:
        original = db.get(SiteModelProvider, mid)
        assert original.deleted_at is None and original.version == 2
        connection = db.get(ModelConnection, cid)
        assert connection.deleted_at is None
        db.add(User(id=uid, email="archive-history@example.test", name="History"))
        db.flush()
        db.add(ThinkingTest(request_id=request_id, actor_user_id=uid, account_id=uid, provider_id=mid,
                            version=2, thinking_version=1, status="complete", result={"text": "kept"}))
        original.deleted_at = datetime.now(timezone.utc)
        db.flush()
        replacement = SiteModelProvider(connection_id=cid, model_id=catalog_id, key="primary", name="New mapping",
                                        model="upstream")
        db.add(replacement)
        db.commit()
        assert replacement.id != mid
        assert db.get(SiteModelProvider, mid) is None
        assert db.get(SiteModelProvider, mid, execution_options={"include_deleted": True}).connection_id == cid
        report = db.get(ThinkingTest, request_id)
        assert (report.provider_id, report.result) == (mid, {"text": "kept"})

    refused = migrate("downgrade", previous, check=False)
    assert refused.returncode != 0 and "重新暴露" in refused.stderr.decode("utf-8", errors="replace")
    with engine.connect() as conn:
        assert conn.scalar(text("SELECT version_num FROM alembic_version")) == revision
        assert conn.scalar(text("SELECT count(*) FROM site_model_providers WHERE key = 'primary'")) == 2
