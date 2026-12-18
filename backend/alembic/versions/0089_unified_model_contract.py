"""扩展标准模型计价与能力，并为向量空间建立暂存列。"""
from collections import defaultdict
from decimal import Decimal

from alembic import op
import sqlalchemy as sa
from pgvector.sqlalchemy import Vector


revision = "0089_unified_model_contract"
down_revision = "0088_pricing_plugins_merge"
branch_labels = depends_on = None

# 新模型、报价或向量生效后不能无损降级；生产回滚必须还原迁移前备份。
RESTORE_BACKUP_REQUIRED = True

CHAT = ("llm_input_tokens", "llm_cached_input_tokens", "llm_output_tokens")


def _scaled(prices, multiplier):
    return {key: {**value, "credits_per_unit": format((Decimal(str(value["credits_per_unit"])) * multiplier).normalize(), "f")}
            for key, value in prices.items() if key in CHAT and value.get("credits_per_unit") is not None}


def _image_table(specs, operation, field):
    selected = [{"key": f"{spec['size']}:{spec['quality']}", "label": f"{spec['size']} · {spec['quality']}",
                 "unit_size": 1, "credits_per_unit": format(Decimal(str(spec[field])).normalize(), "f")}
                for spec in specs if spec.get("operation") == operation and spec.get(field) is not None]
    return ({"unit": "spec", "unit_size": 1, "credits_per_unit": None, "enabled": True,
             "specs": sorted(selected, key=lambda spec: spec["key"])} if selected else None)


def plan_prices(model_prices, mappings):
    """只归并能精确保留售价的数据；异价按原映射保留。"""
    prices = dict(model_prices or {})
    groups = defaultdict(dict)
    legacy_prices = defaultdict(dict)
    legacy_costs = defaultdict(dict)
    enabled = set()
    chat = [mapping for mapping in mappings if mapping["supports_chat"]]
    if chat or any(key in prices for key in CHAT):
        enabled.add("chat")
    factors = {mapping["factor"] for mapping in chat}
    effective_tables = [_scaled(prices, mapping["factor"]) for mapping in chat]
    has_chat_conflict = any(table != effective_tables[0] for table in effective_tables)
    sales_multiplier = next(iter(factors)) if len(factors) == 1 and effective_tables[0] else Decimal(1)
    if has_chat_conflict:
        for mapping in chat:
            legacy_prices[mapping["id"]].update(_scaled(prices, mapping["factor"]))
    for mapping in mappings:
        config = mapping["image_config"] or {}
        for operation, key in (("generate", "image_generation"), ("edit", "image_edit")):
            if not config.get(operation):
                continue
            enabled.add(key)
            source = config.get("specs") or []
            sale = _image_table(source, operation, "credits_per_image")
            cost = _image_table(source, operation, "cost_per_image")
            if sale:
                groups[key][mapping["id"]] = sale
            if cost:
                legacy_costs[mapping["id"]][key] = cost
    for key, by_mapping in groups.items():
        values = list(by_mapping.values())
        if sales_multiplier == 1 and all(value == values[0] for value in values):
            prices[key] = values[0]
        else:
            for mapping_id, old in by_mapping.items():
                legacy_prices[mapping_id][key] = old
    return prices, sales_multiplier, sorted(enabled), legacy_prices, legacy_costs


def _mapping_rows(db):
    by_model = defaultdict(list)
    for row in db.execute(sa.text("""SELECT m.id, m.model_id, m.supports_chat, m.image_config,
                   m.legacy_prices, m.legacy_cost_prices,
                   COALESCE(m.multiplier_override, c.default_multiplier) AS factor
              FROM site_model_providers m JOIN model_connections c ON m.connection_id=c.id""")).mappings():
        by_model[row["model_id"]].append(row)
    return by_model


def _backfill(db):
    models = db.execute(sa.text("SELECT id, prices FROM catalog_models")).mappings().all()
    by_model = _mapping_rows(db)
    update_model = sa.text("""UPDATE catalog_models SET prices=:prices, sales_multiplier=:multiplier,
                              capabilities=:capabilities WHERE id=:id""").bindparams(
        sa.bindparam("prices", type_=sa.JSON()), sa.bindparam("capabilities", type_=sa.JSON()))
    update_mapping = sa.text("""UPDATE site_model_providers SET legacy_prices=:prices, legacy_cost_prices=:costs
                                WHERE id=:id""").bindparams(sa.bindparam("prices", type_=sa.JSON()),
                                                            sa.bindparam("costs", type_=sa.JSON()))
    for model in models:
        prices, multiplier, capabilities, old, costs = plan_prices(model["prices"], by_model[model["id"]])
        db.execute(update_model, {"id": model["id"], "prices": prices, "multiplier": multiplier, "capabilities": capabilities})
        for mapping_id in old.keys() | costs.keys():
            db.execute(update_mapping, {"id": mapping_id, "prices": old.get(mapping_id, {}), "costs": costs.get(mapping_id, {})})


def upgrade():
    op.add_column("catalog_models", sa.Column("capabilities", sa.JSON(), nullable=False, server_default="[]"))
    op.add_column("catalog_models", sa.Column("cost_prices", sa.JSON(), nullable=False, server_default="{}"))
    op.add_column("catalog_models", sa.Column("sales_multiplier", sa.Numeric(8, 4), nullable=False, server_default="1"))
    op.create_check_constraint("ck_catalog_model_sales_multiplier", "catalog_models", "sales_multiplier BETWEEN 0 AND 1000")
    op.add_column("site_model_providers", sa.Column("capabilities", sa.JSON(), nullable=True))
    op.add_column("site_model_providers", sa.Column("legacy_prices", sa.JSON(), nullable=False, server_default="{}"))
    op.add_column("site_model_providers", sa.Column("legacy_cost_prices", sa.JSON(), nullable=False, server_default="{}"))
    op.add_column("site_model_providers", sa.Column("priority", sa.Integer(), nullable=False, server_default="100"))
    op.add_column("site_model_providers", sa.Column("embedding_revision", sa.String(120), nullable=True))
    op.add_column("site_model_providers", sa.Column("embedding_dimension", sa.Integer(), nullable=True))
    op.create_check_constraint("ck_site_model_provider_embedding_dimension", "site_model_providers",
                                "embedding_dimension IS NULL OR embedding_dimension > 0")
    op.drop_constraint("ck_model_connection_protocol", "model_connections", type_="check")
    op.create_check_constraint("ck_model_connection_protocol", "model_connections",
        "api_protocol IN ('chat_completions', 'responses', 'anthropic', 'gemini', 'openai_images', 'openai_responses_images', 'gemini_images', 'openai_embeddings', 'gemini_embeddings', 'openai_rerank', 'cohere_rerank', 'custom')")
    op.add_column("documents", sa.Column("embedding_space_key", sa.String(64), nullable=True))
    op.add_column("documents", sa.Column("embedding_space", sa.JSON(), nullable=True))
    op.add_column("documents", sa.Column("pending_embedding_space", sa.JSON(), nullable=True))
    op.create_index("ix_documents_embedding_space_key", "documents", ["embedding_space_key"])
    op.add_column("chunks", sa.Column("catalog_embedding", Vector(), nullable=True))
    op.add_column("chunks", sa.Column("pending_embedding", Vector(), nullable=True))
    op.add_column("ingestion_jobs", sa.Column("embedding_target", sa.JSON(), nullable=True))
    op.add_column("ingestion_jobs", sa.Column("embedding_rebuild", sa.Boolean(), nullable=False, server_default=sa.false()))
    op.add_column("query_traces", sa.Column("search_models", sa.JSON(), nullable=True))
    op.add_column("chat_messages", sa.Column("catalog_model_id", sa.Uuid(), nullable=True))
    op.create_foreign_key("fk_chat_messages_catalog_model", "chat_messages", "catalog_models", ["catalog_model_id"], ["id"])
    op.create_index("ix_chat_messages_catalog_model_id", "chat_messages", ["catalog_model_id"])
    op.execute("""UPDATE chat_messages AS msg SET catalog_model_id=m.model_id
                  FROM llm_provider_configs AS binding JOIN site_model_providers AS m ON m.id=binding.site_provider_id
                  WHERE msg.provider_id=binding.id""")
    for operation in ("generate", "edit"):
        key = f"{operation}_model_id"
        legacy = f"{operation}_legacy_mapping_id"
        op.add_column("image_model_settings", sa.Column(legacy, sa.Uuid(), nullable=True))
        op.create_foreign_key(f"fk_image_{operation}_legacy_mapping", "image_model_settings", "site_model_providers",
                              [legacy], ["id"], ondelete="SET NULL")
        op.drop_constraint(f"image_model_settings_{key}_fkey", "image_model_settings", type_="foreignkey")
        op.execute(f"""UPDATE image_model_settings s SET {legacy}=m.id, {key}=m.model_id
                       FROM site_model_providers m WHERE m.id=s.{key}""")
        op.create_foreign_key(f"fk_image_{operation}_catalog_model", "image_model_settings", "catalog_models", [key], ["id"])
    _backfill(op.get_bind())


def downgrade():
    db = op.get_bind()
    guard = """SELECT EXISTS (SELECT 1 FROM chunks WHERE catalog_embedding IS NOT NULL OR pending_embedding IS NOT NULL)
        OR EXISTS (SELECT 1 FROM documents WHERE embedding_space_key IS NOT NULL OR embedding_space::text <> 'null'
                   OR pending_embedding_space::text <> 'null')
        OR EXISTS (SELECT 1 FROM query_traces WHERE search_models::text <> 'null')
        OR EXISTS (SELECT 1 FROM ingestion_jobs WHERE embedding_rebuild OR embedding_target::text <> 'null')
        OR EXISTS (SELECT 1 FROM catalog_models WHERE cost_prices::text <> '{}'
                   OR prices::jsonb ?| ARRAY['chat','embedding','rerank'])
        OR EXISTS (SELECT 1 FROM site_model_providers WHERE capabilities::text NOT IN ('null','[]') OR priority <> 100
                   OR embedding_revision IS NOT NULL OR embedding_dimension IS NOT NULL)
        OR EXISTS (SELECT 1 FROM model_connections WHERE api_protocol NOT IN ('chat_completions','responses','anthropic','gemini'))
        OR EXISTS (SELECT 1 FROM usage_events WHERE policy_snapshot->>'source' IN ('catalog_model','legacy_mapping_sale'))
        OR EXISTS (SELECT 1 FROM billing_snapshots WHERE context->>'model_id' IS NOT NULL OR context->>'catalog_model_id' IS NOT NULL)
        OR EXISTS (SELECT 1 FROM model_usage_requests WHERE billing_context->>'catalog_model_id' IS NOT NULL)
        OR EXISTS (SELECT 1 FROM chat_messages msg LEFT JOIN llm_provider_configs b ON b.id=msg.provider_id
                   LEFT JOIN site_model_providers m ON m.id=b.site_provider_id
                   WHERE msg.catalog_model_id IS NOT NULL AND msg.catalog_model_id IS DISTINCT FROM m.model_id)"""
    if db.scalar(sa.text(guard)):
        raise RuntimeError("新模型、报价或向量已生效，无法无损降级；请按备份恢复流程回滚。")
    by_model = _mapping_rows(db)
    for model in db.execute(sa.text("SELECT id, prices, capabilities, sales_multiplier FROM catalog_models")).mappings():
        base = {key: price for key, price in model["prices"].items() if key not in ("image_generation", "image_edit")}
        mappings = by_model[model["id"]]
        expected, multiplier, capabilities, old, costs = plan_prices(base, mappings)
        if (expected != model["prices"] or multiplier != model["sales_multiplier"] or capabilities != sorted(model["capabilities"])
                or any(m["legacy_prices"] != old.get(m["id"], {}) or m["legacy_cost_prices"] != costs.get(m["id"], {})
                       for m in mappings)):
            raise RuntimeError("新模型或售价与旧配置不等价，无法无损降级；请按备份恢复流程回滚。")
    for operation in ("generate", "edit"):
        key = f"{operation}_model_id"
        legacy = f"{operation}_legacy_mapping_id"
        if db.scalar(sa.text(f"""SELECT EXISTS (SELECT 1 FROM image_model_settings s
             LEFT JOIN site_model_providers m ON s.{legacy}=m.id
             WHERE s.{key} IS DISTINCT FROM m.model_id)""")):
            raise RuntimeError("图片默认模型已更新，无法无损降级；请按备份恢复流程回滚。")
    op.execute("""UPDATE catalog_models SET prices=(prices::jsonb - 'image_generation' - 'image_edit')::json
                   WHERE prices::jsonb ?| ARRAY['image_generation', 'image_edit']""")
    for operation in ("generate", "edit"):
        key = f"{operation}_model_id"
        legacy = f"{operation}_legacy_mapping_id"
        op.drop_constraint(f"fk_image_{operation}_catalog_model", "image_model_settings", type_="foreignkey")
        op.execute(f"UPDATE image_model_settings SET {key}={legacy}")
        op.create_foreign_key(f"image_model_settings_{key}_fkey", "image_model_settings", "site_model_providers", [key], ["id"])
        op.drop_column("image_model_settings", legacy)
    op.drop_index("ix_chat_messages_catalog_model_id", table_name="chat_messages")
    op.drop_column("chat_messages", "catalog_model_id")
    op.drop_column("query_traces", "search_models")
    op.drop_column("ingestion_jobs", "embedding_rebuild")
    op.drop_column("ingestion_jobs", "embedding_target")
    op.drop_column("chunks", "pending_embedding")
    op.drop_column("chunks", "catalog_embedding")
    op.drop_index("ix_documents_embedding_space_key", table_name="documents")
    op.drop_column("documents", "pending_embedding_space")
    op.drop_column("documents", "embedding_space")
    op.drop_column("documents", "embedding_space_key")
    op.drop_constraint("ck_site_model_provider_embedding_dimension", "site_model_providers", type_="check")
    op.drop_column("site_model_providers", "embedding_dimension")
    op.drop_column("site_model_providers", "embedding_revision")
    op.drop_column("site_model_providers", "priority")
    op.drop_column("site_model_providers", "legacy_cost_prices")
    op.drop_column("site_model_providers", "legacy_prices")
    op.drop_column("site_model_providers", "capabilities")
    op.drop_constraint("ck_catalog_model_sales_multiplier", "catalog_models", type_="check")
    op.drop_column("catalog_models", "sales_multiplier")
    op.drop_column("catalog_models", "cost_prices")
    op.drop_column("catalog_models", "capabilities")
    op.drop_constraint("ck_model_connection_protocol", "model_connections", type_="check")
    op.create_check_constraint("ck_model_connection_protocol", "model_connections",
        "api_protocol IN ('chat_completions', 'responses', 'anthropic', 'gemini')")
