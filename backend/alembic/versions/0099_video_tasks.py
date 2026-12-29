"""记录视频生成、编辑及异步交付状态。"""
from alembic import op
import sqlalchemy as sa

revision = "0099_video_tasks"
down_revision = "0098_search_protocols"


def upgrade():
    op.create_table(
        "video_tasks",
        sa.Column("id", sa.UUID, primary_key=True),
        sa.Column("account_id", sa.UUID, sa.ForeignKey("users.id"), nullable=False, index=True),
        sa.Column("mapping_id", sa.UUID, sa.ForeignKey("site_model_providers.id"), nullable=False),
        sa.Column("agent_tool_execution_id", sa.UUID, unique=True),
        sa.Column("session_hash", sa.String(64), nullable=False),
        sa.Column("idempotency_key", sa.String(128), nullable=False),
        sa.Column("status", sa.String(32), nullable=False, index=True),
        sa.Column("payload", sa.JSON, nullable=False),
        sa.Column("snapshot", sa.JSON, nullable=False),
        sa.Column("held_credits", sa.Numeric(24, 4), nullable=False),
        sa.Column("charged_credits", sa.Numeric(24, 4), nullable=False),
        sa.Column("settled", sa.Boolean, nullable=False),
        sa.Column("upstream_request_id", sa.String(200)),
        sa.Column("resource", sa.JSON),
        sa.Column("error", sa.String(500)),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("account_id", "idempotency_key", name="uq_video_task_request"),
    )


def downgrade():
    op.drop_table("video_tasks")
