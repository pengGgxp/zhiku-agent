"""按图片操作维护可选标准模型，保留原有默认值及历史价格绑定。"""
from alembic import op
import sqlalchemy as sa

revision = "0095_image_model_options"
down_revision = "0094_chat_attachment_manifest"
branch_labels = depends_on = None

RESTORE_BACKUP_REQUIRED = True


def upgrade():
    op.create_table(
        "image_model_options",
        sa.Column("operation", sa.String(8), primary_key=True),
        sa.Column("model_id", sa.Uuid(), sa.ForeignKey("catalog_models.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("sort_order", sa.Integer(), nullable=False),
        sa.Column("description", sa.String(500), nullable=False),
        sa.Column("agent_selectable", sa.Boolean(), nullable=False),
        sa.Column("user_selectable", sa.Boolean(), nullable=False),
        sa.CheckConstraint("operation IN ('generate', 'edit')", name="ck_image_model_option_operation"),
        sa.CheckConstraint("sort_order >= 0", name="ck_image_model_option_order"),
    )
    for operation in ("generate", "edit"):
        op.execute(f"""
            INSERT INTO image_model_options
                (operation, model_id, enabled, sort_order, description, agent_selectable, user_selectable)
            SELECT '{operation}', {operation}_model_id, true, 0, '', true, true
            FROM image_model_settings WHERE id = 1 AND {operation}_model_id IS NOT NULL
        """)


def downgrade():
    op.drop_table("image_model_options")
