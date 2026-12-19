"""为会话附件添加原始摘要和模型输入方式，不改历史记录。"""
from alembic import op
import sqlalchemy as sa

revision = "0094_chat_attachment_manifest"
down_revision = "0093_catalog_model_identity"
branch_labels = depends_on = None

RESTORE_BACKUP_REQUIRED = True


def upgrade():
    op.add_column("chat_messages", sa.Column("attachment_manifest", sa.JSON(), nullable=False, server_default="{}"))


def downgrade():
    raise RuntimeError("旧版本无法还原附件传递方式，请恢复升级前的数据库备份")
