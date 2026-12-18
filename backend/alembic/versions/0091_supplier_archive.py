"""保留已归档的供应商连接、映射和历史引用。"""
from alembic import op
import sqlalchemy as sa

revision = "0091_supplier_archive"
down_revision = "0090_search_model_defaults"
branch_labels = depends_on = None

# 旧版本无法保留供应商归档状态；生产回滚必须还原迁移前备份。
RESTORE_BACKUP_REQUIRED = True

CONNECTIONS = "model_connections"
MAPPINGS = "site_model_providers"
ACTIVE_INDEXES = (
    ("uq_active_connection_model", ("connection_id", "model")),
    ("uq_active_site_model_provider_key", ("key",)),
)


def upgrade():
    for table in (CONNECTIONS, MAPPINGS):
        op.add_column(table, sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True))
    for name, columns in ACTIVE_INDEXES:
        op.create_index(name, MAPPINGS, columns, unique=True, postgresql_where=sa.text("deleted_at IS NULL"))
    op.drop_constraint("uq_connection_model", MAPPINGS, type_="unique")
    op.drop_constraint("site_model_providers_key_key", MAPPINGS, type_="unique")


def downgrade():
    conn = op.get_bind()
    # 不能重新暴露历史线路；锁定两张表避免检查之后才发生归档。
    conn.execute(sa.text("LOCK TABLE model_connections, site_model_providers IN ACCESS EXCLUSIVE MODE"))
    if conn.scalar(sa.text("""SELECT EXISTS (SELECT 1 FROM model_connections WHERE deleted_at IS NOT NULL)
        OR EXISTS (SELECT 1 FROM site_model_providers WHERE deleted_at IS NOT NULL)""")):
        raise RuntimeError("降级会重新暴露已归档的供应商连接或映射，请恢复迁移前的数据库备份。")
    op.create_unique_constraint("uq_connection_model", MAPPINGS, ["connection_id", "model"])
    op.create_unique_constraint("site_model_providers_key_key", MAPPINGS, ["key"])
    for name, _ in ACTIVE_INDEXES:
        op.drop_index(name, table_name=MAPPINGS)
    for table in (MAPPINGS, CONNECTIONS):
        op.drop_column(table, "deleted_at")
