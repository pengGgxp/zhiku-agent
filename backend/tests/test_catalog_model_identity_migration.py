"""验证身份升级保留存量、只释放退役配置的唯一值。"""
import importlib.util
from pathlib import Path
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy.exc import IntegrityError


def _load_migration():
    path = Path(__file__).parents[1] / "alembic/versions/0093_catalog_model_identity.py"
    spec = importlib.util.spec_from_file_location("catalog_model_identity_migration", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_upgrade_keeps_duplicate_names_old_mapping_foreign_key_and_usage():
    migration = _load_migration()
    engine = sa.create_engine("sqlite://")
    with engine.begin() as db:
        metadata = sa.MetaData()
        models = sa.Table("catalog_models", metadata, sa.Column("id", sa.Uuid(), primary_key=True),
            sa.Column("name", sa.String(120), nullable=False), sa.Column("source_key", sa.String(500)),
            sa.Column("source_metadata", sa.JSON(), nullable=False), sa.Column("version", sa.Integer, nullable=False),
            sa.Column("prices", sa.JSON(), nullable=False), sa.UniqueConstraint("source_key", name="uq_catalog_models_source_key"))
        providers = sa.Table("site_model_providers", metadata, sa.Column("id", sa.Uuid(), primary_key=True),
            sa.Column("model_id", sa.Uuid(), sa.ForeignKey("catalog_models.id"), nullable=False))
        usage = sa.Table("usage_events", metadata, sa.Column("id", sa.Uuid(), primary_key=True),
            sa.Column("policy_snapshot", sa.JSON(), nullable=False))
        metadata.create_all(db)
        first, second, mapping, event_id = uuid4(), uuid4(), uuid4(), uuid4()
        sale = {"llm_input_tokens": {"unit": "tokens", "unit_size": 1_000_000, "credits_per_unit": "2"}}
        historical = {"source": "models.dev", "canonical_model_id": "official/m", "imported_prices": sale}
        db.execute(models.insert(), [
            {"id": first, "name": "Same", "source_key": "a:m", "version": 9, "prices": sale, "source_metadata": historical},
            {"id": second, "name": "Same", "source_key": "b:m", "version": 7, "prices": {}, "source_metadata": historical}])
        db.execute(providers.insert().values(id=mapping, model_id=first))
        db.execute(usage.insert().values(id=event_id, policy_snapshot={"model_id": str(first), "prices": sale}))
        with Operations.context(MigrationContext.configure(db)):
            migration.upgrade()
        models = sa.Table("catalog_models", sa.MetaData(), autoload_with=db)
        sources = sa.Table("catalog_model_sources", sa.MetaData(), autoload_with=db)
        rows = {str(row["id"]): row for row in db.execute(sa.select(models)).mappings()}
        assert {row["model_key"] for row in rows.values()} == {f"legacy:{first.hex}", f"legacy:{second.hex}"}
        assert rows[first.hex]["prices"] == sale and rows[first.hex]["version"] == 9
        assert all(row["technical_parameters"] == {} and row["canonical_model_id"] is None for row in rows.values())
        aliases = {row.source_key: row for row in db.execute(sa.select(sources))}
        assert aliases["a:m"].model_id == first.hex and aliases["b:m"].model_id == second.hex
        assert aliases["a:m"].price_baseline == sale and aliases["a:m"].source_metadata == historical
        assert db.execute(sa.select(providers.c.model_id)).scalar_one() == first
        assert sa.inspect(db).get_foreign_keys("site_model_providers")[0]["referred_table"] == "catalog_models"
        assert db.execute(sa.select(usage.c.policy_snapshot)).scalar_one() == {"model_id": str(first), "prices": sale}
        assert db.execute(sa.text("SELECT technical_parameters FROM site_model_providers")).scalar_one() == "{}"
        duplicate = {"id": uuid4().hex, "name": "New", "model_key": f"legacy:{first.hex}", "source_key": "a:m",
                     "version": 1, "prices": {}, "source_metadata": {}}
        with pytest.raises(IntegrityError), db.begin_nested():
            db.execute(models.insert().values(**duplicate))
        db.execute(models.update().where(models.c.id == first.hex).values(retired_at=sa.func.current_timestamp()))
        db.execute(sources.update().where(sources.c.model_id == first.hex).values(retired_at=sa.func.current_timestamp()))
        db.execute(models.insert().values(**duplicate))
        db.execute(sources.insert().values(id=uuid4().hex, model_id=duplicate["id"], source="models.dev", source_key="a:m"))
        assert db.execute(sa.select(sa.func.count()).select_from(models)).scalar_one() == 3
    assert migration.RESTORE_BACKUP_REQUIRED
    with pytest.raises(RuntimeError, match="恢复迁移前"):
        migration.downgrade()
