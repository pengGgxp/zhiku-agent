"""保留存量语义索引，新建知识库默认经济模式。"""
import sqlalchemy as sa
from alembic import op

revision = "0097_knowledge_modes"
down_revision = "0096_file_uploads"


def upgrade():
    op.execute("ALTER TYPE embeddingstatus ADD VALUE IF NOT EXISTS 'SKIPPED'")
    for table in ("knowledge_bases", "documents"):
        op.add_column(table, sa.Column("search_mode", sa.String(12), nullable=False, server_default="smart"))
    op.alter_column("knowledge_bases", "search_mode", server_default="economy")
    op.add_column("ingestion_jobs", sa.Column("upgrade_account_id", sa.Uuid()))


def downgrade():
    # 旧版无法表达经济文档；避免回滚后自动触发付费索引。
    if op.get_bind().scalar(sa.text("SELECT EXISTS (SELECT 1 FROM documents WHERE search_mode='economy')")):
        raise RuntimeError("存在经济文档，请恢复升级前备份")
    op.drop_column("ingestion_jobs", "upgrade_account_id")
    for table in ("documents", "knowledge_bases"):
        op.drop_column(table, "search_mode")
