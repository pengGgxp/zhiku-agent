"""保存 models.dev 来源模型信息与抓取价格。"""
from alembic import op
import sqlalchemy as sa

revision = "0085_models_dev_pricing_import"
down_revision = "0084_catalog_model_pricing"
branch_labels = depends_on = None


def upgrade():
    op.add_column("catalog_models", sa.Column("source_key", sa.String(length=500), nullable=True))
    op.create_unique_constraint("uq_catalog_models_source_key", "catalog_models", ["source_key"])
    op.add_column("catalog_models", sa.Column("source_metadata", sa.JSON(), nullable=False, server_default="{}"))


def downgrade():
    op.drop_column("catalog_models", "source_metadata")
    op.drop_constraint("uq_catalog_models_source_key", "catalog_models", type_="unique")
    op.drop_column("catalog_models", "source_key")
