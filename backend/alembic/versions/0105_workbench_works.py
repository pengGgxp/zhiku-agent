"""为图片和视频建立独立作品并关联候选任务。"""
import sqlalchemy as sa
from alembic import op

revision = "0105_workbench_works"
down_revision = "0104_message_work_reference"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table("workbench_works",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("account_id", sa.Uuid(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("kind", sa.String(48), nullable=False),
        sa.Column("title", sa.String(120), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("state", sa.JSON(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False))
    op.create_index("ix_workbench_works_account_id", "workbench_works", ["account_id"])
    for table in ("image_tasks", "video_tasks"):
        op.add_column(table, sa.Column("workbench_work_id", sa.Uuid(), nullable=True))
        op.add_column(table, sa.Column("workbench_version", sa.Integer(), nullable=True))
        op.create_foreign_key(f"fk_{table}_workbench_work", table, "workbench_works",
                              ["workbench_work_id"], ["id"], ondelete="SET NULL")
        op.create_index(f"ix_{table}_workbench_work_id", table, ["workbench_work_id"])


def downgrade():
    for table in ("video_tasks", "image_tasks"):
        op.drop_index(f"ix_{table}_workbench_work_id", table_name=table)
        op.drop_constraint(f"fk_{table}_workbench_work", table, type_="foreignkey")
        op.drop_column(table, "workbench_version")
        op.drop_column(table, "workbench_work_id")
    op.drop_table("workbench_works")
