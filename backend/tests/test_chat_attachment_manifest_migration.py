from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.config import Config
from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
from alembic.script import ScriptDirectory


def test_attachment_manifest_migration_is_additive_with_one_head(monkeypatch):
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    scripts = ScriptDirectory.from_config(config)
    assert scripts.get_heads() == ["0094_chat_attachment_manifest"]
    revision = scripts.get_revision("0094_chat_attachment_manifest")
    assert revision.down_revision == "0093_catalog_model_identity"
    engine = sa.create_engine("sqlite://")
    with engine.begin() as db:
        db.execute(sa.text("CREATE TABLE chat_messages (id INTEGER PRIMARY KEY, content TEXT NOT NULL)"))
        db.execute(sa.text("INSERT INTO chat_messages (id, content) VALUES (1, 'history')"))
        monkeypatch.setattr(revision.module, "op", Operations(MigrationContext.configure(db)))
        revision.module.upgrade()
        assert db.execute(sa.text("SELECT content, attachment_manifest FROM chat_messages")).one() == ("history", "{}")
        assert revision.module.RESTORE_BACKUP_REQUIRED
        with pytest.raises(RuntimeError, match="备份"):
            revision.module.downgrade()
