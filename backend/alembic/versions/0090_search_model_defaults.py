"""记录管理员显式选择的站点检索标准模型。"""
from alembic import op
import sqlalchemy as sa

revision = "0090_search_model_defaults"
down_revision = "0089_unified_model_contract"
branch_labels = depends_on = None

# 旧版本无法保留管理员选定的检索模型；生产回滚不得静默清除选择。
RESTORE_BACKUP_REQUIRED = True


def upgrade():
    defaults = op.create_table(
        "search_model_settings",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("embedding_model_id", sa.Uuid(), nullable=True),
        sa.Column("rerank_model_id", sa.Uuid(), nullable=True),
        sa.Column("version", sa.Integer(), nullable=False, server_default="1"),
        sa.CheckConstraint("id = 1", name="ck_search_model_settings_singleton"),
        sa.CheckConstraint("version >= 1", name="ck_search_model_settings_version"),
        sa.ForeignKeyConstraint(["embedding_model_id"], ["catalog_models.id"], name="fk_search_defaults_embedding_model"),
        sa.ForeignKeyConstraint(["rerank_model_id"], ["catalog_models.id"], name="fk_search_defaults_rerank_model"),
    )
    op.bulk_insert(defaults, [{"id": 1}])


def downgrade():
    db = op.get_bind()
    # 阻止检查与删除之间再次写入选择。
    db.execute(sa.text("LOCK TABLE search_model_settings IN ACCESS EXCLUSIVE MODE"))
    if db.scalar(sa.text("""SELECT EXISTS (SELECT 1 FROM search_model_settings
                   WHERE embedding_model_id IS NOT NULL OR rerank_model_id IS NOT NULL)""")):
        raise RuntimeError("降级会清除已选择的站点检索模型；请先在管理端显式解除选择。")
    op.drop_table("search_model_settings")
