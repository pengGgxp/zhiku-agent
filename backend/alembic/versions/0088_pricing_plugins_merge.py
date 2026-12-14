"""合并模型定价和工作区插件的迁移分支。"""

revision = "0088_pricing_plugins_merge"
down_revision = ("0085_models_dev_pricing_import", "0087_workspace_plugins")
branch_labels = depends_on = None


def upgrade():
    pass


def downgrade():
    pass
