"""私有分片上传、单文件额度与大文件元数据。"""
import sqlalchemy as sa
from alembic import op

revision = "0096_file_uploads"
down_revision = "0095_image_model_options"
tables = ("workspace_files", "workspace_file_versions", "chat_attachments", "storage_migration_objects")


def upgrade():
    for table in tables:
        op.alter_column(table, "size_bytes", type_=sa.BigInteger())
    op.add_column("storage_quota_settings", sa.Column("upload_limit_bytes", sa.BigInteger(),
        nullable=False, server_default="5368709120"))
    op.create_table("file_uploads",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("account_id", sa.Uuid(), sa.ForeignKey("users.id"), nullable=False, index=True),
        sa.Column("signature", sa.String(64), nullable=False),
        sa.Column("path", sa.String(512), nullable=False),
        sa.Column("source", sa.String(24), nullable=False),
        sa.Column("revision", sa.String(64)),
        sa.Column("object_key", sa.String(500), nullable=False),
        sa.Column("multipart_id", sa.String(512), nullable=False),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("reserved_bytes", sa.BigInteger(), nullable=False),
        sa.Column("state", sa.String(16), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False, index=True),
        sa.Column("result", sa.JSON()))


def downgrade():
    for table in tables:
        op.alter_column(table, "size_bytes", type_=sa.Integer())
    op.drop_table("file_uploads")
    op.drop_column("storage_quota_settings", "upload_limit_bytes")
