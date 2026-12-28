"""检索线路的空协议沿用供应商连接。"""
import sqlalchemy as sa
from alembic import op

revision = "0098_search_protocols"
down_revision = "0097_knowledge_modes"


def upgrade():
    for name in ("embedding_protocol", "rerank_protocol"):
        op.add_column("site_model_providers", sa.Column(name, sa.String(30), nullable=True))


def downgrade():
    for name in ("embedding_protocol", "rerank_protocol"):
        op.drop_column("site_model_providers", name)
