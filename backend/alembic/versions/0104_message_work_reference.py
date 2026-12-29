"""用户消息保留发送时的作品定位。"""
import sqlalchemy as sa
from alembic import op

revision = "0104_message_work_reference"
down_revision = "0103_merge_audio_video"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("chat_messages", sa.Column("work_reference", sa.JSON(), nullable=True))


def downgrade():
    op.drop_column("chat_messages", "work_reference")
