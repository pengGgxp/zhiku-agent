from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.config import Config
from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
from alembic.script import ScriptDirectory


@pytest.fixture(scope="module")
def scripts():
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "alembic"))
    return ScriptDirectory.from_config(config)


def test_migrations_have_one_head(scripts):
    assert len(scripts.get_heads()) == 1


def test_file_uploads_follows_image_model_options(scripts):
    assert scripts.get_revision("0096_file_uploads").down_revision == "0095_image_model_options"


def test_attachment_manifest_migration_is_additive(scripts, monkeypatch):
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
