"""音频作品、片段历史与任务交付记录。"""
import sqlalchemy as sa
from alembic import op

revision = "0099_audio_records"
down_revision = "0098_search_protocols"
branch_labels = depends_on = None


def upgrade():
    op.create_table("audio_works",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("account_id", sa.Uuid(), sa.ForeignKey("users.id"), nullable=False, index=True),
        sa.Column("title", sa.String(120), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("segments", sa.JSON(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()))
    op.create_table("audio_tasks",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("account_id", sa.Uuid(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("work_id", sa.Uuid(), sa.ForeignKey("audio_works.id"), index=True),
        sa.Column("request_key", sa.String(128), nullable=False),
        sa.Column("digest", sa.String(64), nullable=False),
        sa.Column("request", sa.JSON(), nullable=False),
        sa.Column("status", sa.String(24), nullable=False, index=True),
        sa.Column("error", sa.Text()),
        sa.Column("receipt", sa.JSON(), nullable=False),
        sa.Column("object_key", sa.Text()),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("content_type", sa.String(120)),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("account_id", "request_key", name="uq_audio_request"))


def downgrade():
    if op.get_bind().scalar(sa.text("SELECT EXISTS (SELECT 1 FROM audio_works)")):
        raise RuntimeError("请先备份并迁移音频作品")
    op.drop_table("audio_tasks")
    op.drop_table("audio_works")
