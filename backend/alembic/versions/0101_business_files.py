"""业务私有文件登记，独立于挂载目录。"""
import sqlalchemy as sa
from alembic import op

revision = "0101_business_files"
down_revision = "0100_audio_voices"
branch_labels = depends_on = None


def upgrade():
    op.create_table("business_files",
        sa.Column("object_key", sa.Text(), primary_key=True),
        sa.Column("account_id", sa.Uuid(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("domain", sa.String(48), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("content_type", sa.String(255), nullable=False),
        sa.Column("content_hash", sa.String(64), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False))
    op.create_index("ix_business_files_account_id", "business_files", ["account_id"])


def downgrade():
    if op.get_bind().scalar(sa.text("SELECT EXISTS (SELECT 1 FROM business_files)")):
        raise RuntimeError("请先迁移业务文件，避免丢失文件归属")
    op.drop_table("business_files")
