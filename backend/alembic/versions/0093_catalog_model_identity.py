"""引入固定模型身份、目录来源别名和可选技术参数，不合并旧模型。"""
from uuid import uuid4

from alembic import op
import sqlalchemy as sa

revision = "0093_catalog_model_identity"
down_revision = "0092_models_dev_million_tokens"
branch_labels = depends_on = None

# 旧版本无法表示多个来源、技术参数或已退役后重用的身份。
RESTORE_BACKUP_REQUIRED = True


def upgrade():
    op.add_column("catalog_models", sa.Column("model_key", sa.String(200)))
    op.add_column("catalog_models", sa.Column("canonical_model_id", sa.String(300)))
    op.add_column("catalog_models", sa.Column("retired_at", sa.DateTime(timezone=True)))
    for table in ("catalog_models", "site_model_providers"):
        op.add_column(table, sa.Column("technical_parameters", sa.JSON(), nullable=False, server_default="{}"))
    op.create_table(
        "catalog_model_sources",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("model_id", sa.Uuid(), sa.ForeignKey("catalog_models.id"), nullable=False),
        sa.Column("source", sa.String(100), nullable=False),
        sa.Column("source_key", sa.String(500), nullable=False),
        sa.Column("source_metadata", sa.JSON(), nullable=False, server_default="{}"),
        sa.Column("parameter_baseline", sa.JSON(), nullable=False, server_default="{}"),
        sa.Column("price_baseline", sa.JSON(), nullable=False, server_default="{}"),
        sa.Column("retired_at", sa.DateTime(timezone=True)),
    )
    op.create_index("ix_catalog_model_sources_model_id", "catalog_model_sources", ["model_id"])
    db = op.get_bind()
    catalog = sa.table("catalog_models", sa.column("id", sa.Uuid()), sa.column("model_key", sa.String()),
                       sa.column("source_key", sa.String()), sa.column("source_metadata", sa.JSON()))
    aliases = sa.table("catalog_model_sources", sa.column("id", sa.Uuid()), sa.column("model_id", sa.Uuid()),
                       sa.column("source", sa.String()), sa.column("source_key", sa.String()),
                       sa.column("source_metadata", sa.JSON()), sa.column("price_baseline", sa.JSON()))
    for row in db.execute(sa.select(catalog.c.id, catalog.c.source_key, catalog.c.source_metadata)).mappings().all():
        # UUID 衍生身份不受重名、上游命名或历史重复影响；不改变原有版本、价格和外键。
        db.execute(catalog.update().where(catalog.c.id == row["id"]).values(model_key=f"legacy:{row['id'].hex}"))
        if row["source_key"]:
            metadata = row["source_metadata"] or {}
            source = metadata.get("source") or "models.dev"
            db.execute(aliases.insert().values(id=uuid4(), model_id=row["id"], source=source,
                       source_key=row["source_key"], source_metadata=metadata,
                       price_baseline=metadata.get("imported_prices") or {}))
    with op.batch_alter_table("catalog_models") as batch:
        batch.alter_column("model_key", existing_type=sa.String(200), nullable=False)
        batch.drop_constraint("uq_catalog_models_source_key", type_="unique")
    active = sa.text("retired_at IS NULL")
    for name, table, columns in (
        ("uq_active_catalog_model_key", "catalog_models", ["model_key"]),
        ("uq_active_catalog_canonical_id", "catalog_models", ["canonical_model_id"]),
        ("uq_active_catalog_source_key", "catalog_models", ["source_key"]),
        ("uq_active_catalog_model_source", "catalog_model_sources", ["source", "source_key"]),
    ):
        op.create_index(name, table, columns, unique=True, postgresql_where=active, sqlite_where=active)


def downgrade():
    raise RuntimeError("旧版本无法表示目录别名、技术参数或退役身份；如需回滚，请恢复迁移前数据库备份。")
