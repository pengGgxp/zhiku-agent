"""有谱声音资产与上游映射。"""
import sqlalchemy as sa
from alembic import op

revision = "0100_audio_voices"
down_revision = "0099_audio_records"
branch_labels = depends_on = None


def upgrade():
    op.create_table("audio_voices",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("account_id", sa.Uuid(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("voice_key", sa.String(100), nullable=False),
        sa.Column("name", sa.String(80), nullable=False),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("favorite", sa.Boolean(), nullable=False),
        sa.Column("settings", sa.JSON(), nullable=False),
        sa.Column("bindings", sa.JSON(), nullable=False),
        sa.Column("object_key", sa.Text()),
        sa.Column("size_bytes", sa.BigInteger(), nullable=False),
        sa.Column("content_type", sa.String(120)),
        sa.Column("content_hash", sa.String(64)),
        sa.UniqueConstraint("account_id", "voice_key", name="uq_audio_voice"))


def downgrade():
    if op.get_bind().scalar(sa.text("SELECT EXISTS (SELECT 1 FROM audio_voices)")):
        raise RuntimeError("请先备份并迁移声音库")
    op.drop_table("audio_voices")
