"""按账号保存视频时间轴和原始素材引用。"""
import sqlalchemy as sa
from alembic import op

revision = "0099_video_projects"
down_revision = "0098_search_protocols"


def upgrade():
    op.create_table("video_projects",
        sa.Column("account_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("project_id", sa.String(128), primary_key=True),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("document", sa.JSON(), nullable=False),
        sa.Column("originals", sa.JSON(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False))


def downgrade():
    op.drop_table("video_projects")
