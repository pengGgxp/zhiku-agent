"""验证现价换单位不会改动主备、成本、冻结报价或真实积分扣账。"""
import importlib.util
from copy import deepcopy
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi import HTTPException
import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.billing import model_pricing_import, model_readiness, model_usage, workspace
from app.billing.catalog_prices import CHAT, LEGACY_CHAT, resolve_mapping_cost, token_rate
from app.billing.credits import ensure_account
from app.infra.db import Base
from app.model_catalog import providers, routing
from app.models import (BillingSnapshot, CatalogModel, CreditLedgerEntry, LLMProviderConfig, ModelBillingSettings,
                        ModelCallUsage, ModelConnection, ModelUsageRequest, SiteModelProvider, UsageEvent, User,
                        UserModelPolicy)


def migrate(connection):
    path = Path(__file__).parents[1] / "alembic/versions/0092_models_dev_million_tokens.py"
    spec = importlib.util.spec_from_file_location("models_dev_million", path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    with Operations.context(MigrationContext.configure(connection)):
        migration.upgrade()
    return migration


@pytest.fixture
def db():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with Session(engine) as session:
        yield session
    engine.dispose()


def rate(credits, size=1000, **extra):
    return {"unit": "tokens", "unit_size": size, "credits_per_unit": credits, "enabled": True, **extra}


@pytest.mark.parametrize("rounds", [1, 3])
def test_migration_matches_actual_debit_and_preserves_frozen_prices(db, monkeypatch, rounds):
    monkeypatch.setattr(providers, "_decrypt_api_key", lambda encrypted: encrypted)
    actor = User(name="测试", email="million@example.test")
    db.add(actor)
    db.flush()
    ensure_account(db, actor.id, initial=100)
    db.add(ModelBillingSettings(id=1, enabled=True, shared_pricing_enabled=True))
    input_key, cached_key, output_key = LEGACY_CHAT
    independent = {cached_key: rate("0.2345")}
    non_chat = rate("0.6789")
    imported = {input_key: rate("0.1000"), cached_key: rate(0), output_key: rate("300", 1_000_000)}
    metadata = {"source": "models.dev", "cost_usd_per_1m": {"input": 1, "cache_read": 0, "output": 3},
                "imported_prices": imported, "fetched_at": "historical"}
    catalog = CatalogModel(name="Chat", capabilities=["chat", "embedding"], version=7,
        source_key="source:chat", source_metadata=metadata, sales_multiplier=Decimal("1.5"), cost_prices=independent,
        prices={"chat": {"input_tokens": rate("0.1234"), "cached_input_tokens": rate(0)},
                output_key: imported[output_key], "embedding": non_chat})
    manual = CatalogModel(name="手工", capabilities=["chat"], prices=imported)
    already_million = {input_key: rate("100", 1_000_000), cached_key: rate(0, 1_000_000), output_key: imported[output_key]}
    unchanged = CatalogModel(name="已是百万", source_key="source:million", prices=already_million,
                             source_metadata={**metadata, "imported_prices": already_million})
    db.add_all([catalog, manual, unchanged])
    db.flush()
    db.add(UserModelPolicy(user_id=actor.id, billing_multiplier_percent=125, available_models=[str(catalog.id)]))

    def line(name, priority, **extra):
        connection = ModelConnection(name=name, base_url="https://example.invalid", encrypted_api_key="test-only",
                                     enabled=True, default_multiplier=Decimal("1.75"))
        db.add(connection)
        db.flush()
        mapping = SiteModelProvider(connection_id=connection.id, model_id=catalog.id, model=name, name=name,
                                   key=name, priority=priority, enabled=True, **extra)
        db.add(mapping)
        db.flush()
        binding = LLMProviderConfig(account_id=actor.id, site_provider_id=mapping.id, key=name, name=name,
                                    base_url="", model=name, encrypted_api_key="", enabled=True)
        db.add(binding)
        db.flush()
        return mapping, binding

    primary, binding = line("primary", 300)
    old, legacy_binding = line("legacy", 200, multiplier_override=Decimal(0),
        legacy_prices={input_key: rate("0.1851")}, legacy_cost_prices={output_key: rate("0.4")})
    other_old, other_legacy_binding = line("other", 100, legacy_prices={input_key: rate("185.1", 1_000_000)})
    same_old, same_legacy_binding = line("same-legacy", 90, legacy_prices={input_key: rate("0.1851")})
    worse, _ = line("worse", 400, legacy_prices={input_key: rate("0.1852")})
    db.commit()

    def begin(association):
        request = uuid4()
        model_usage.start_request(db, actor.id, actor.id, request, association.id, 1)
        workspace.operation_snapshot(db, actor.id, request, "model", capabilities=tuple(CHAT),
                                     provider_id=association.id, model_id=catalog.id)
        db.commit()
        return request

    def record_calls(request, count):
        provider = SimpleNamespace(status=SimpleNamespace(provider_id=str(binding.id), provider_key=binding.key, model="primary"))
        for _ in range(count):
            call = model_usage.begin_call(db, request, provider)
            model_usage.finish_call(db, request, call,
                                    {"input_tokens": 753, "cached_input_tokens": 1501, "completion_tokens": 2003},
                                    "completed")

    def settle(request):
        charged = model_usage.finalize_request(db, request, "completed")
        db.commit()
        debit = db.scalars(select(CreditLedgerEntry).where(CreditLedgerEntry.kind == "usage_settlement",
            CreditLedgerEntry.idempotency_key == f"model:{request}:charge")).one()
        events = db.scalars(select(UsageEvent).where(UsageEvent.request_id == request)
            .order_by(UsageEvent.idempotency_key)).all()
        assert debit.amount == -charged and sum(event.credits for event in events) == charged
        assert model_usage.finalize_request(db, request, "completed") == charged
        return charged, [(event.capability, event.credits, event.policy_snapshot["cost_credits"]) for event in events]

    earlier = begin(binding)
    record_calls(earlier, rounds)
    before = settle(earlier)
    assert before[0] > 0
    ledger = {row.id: (row.amount, row.balance_after) for row in db.scalars(select(CreditLedgerEntry))}
    snapshot = db.scalar(select(BillingSnapshot).where(BillingSnapshot.request_id == earlier))
    historical = [(row, deepcopy(row.policy_snapshot)) for row in db.scalars(select(UsageEvent))]
    frozen_old = begin(binding)
    record_calls(frozen_old, 1)
    inflight = db.scalar(select(ModelCallUsage).where(ModelCallUsage.request_id == frozen_old))
    frozen = db.get(ModelUsageRequest, frozen_old)
    frozen_legacy = db.get(ModelUsageRequest, begin(legacy_binding))
    payloads = (deepcopy(snapshot.context), deepcopy(frozen.billing_context), deepcopy(inflight.prices))
    line_costs = {(m.id, k): resolve_mapping_cost(db, m.id, k) for k in CHAT for m in (primary, old)}
    args = {"model_id": catalog.id, "account_id": actor.id, "capability": "chat"}
    # 同价异单位与真实异价在迁移前后保持同一个候选集、顺序和运行时签名。
    expected = routing.resolve_candidates(db, **args)
    assert [q.mapping_id for q in expected] == [worse.id]
    args["mapping_scope"] = {primary.id, old.id, other_old.id, same_old.id}
    expected = routing.resolve_candidates(db, **args)
    assert [q.mapping_id for q in expected] == [primary.id, old.id, other_old.id, same_old.id]

    def manual_fields():
        imported = model_pricing_import._chat_policy(catalog.source_metadata["imported_prices"])
        return model_pricing_import._manual_fields(model_pricing_import._chat_policy(catalog.prices), imported, imported)

    assert manual_fields() == {input_key}

    migration = migrate(db.connection())
    db.commit()
    assert migration.RESTORE_BACKUP_REQUIRED is True
    with pytest.raises(RuntimeError, match="恢复迁移前"):
        migration.downgrade()
    assert catalog.version == 8 and manual.version == unchanged.version == 1
    assert catalog.prices["chat"] == {"input_tokens": rate("123.4", 1_000_000),
                                      "cached_input_tokens": rate("0", 1_000_000)}
    assert catalog.prices[output_key] == imported[output_key] and catalog.prices["embedding"] == non_chat
    assert catalog.cost_prices == independent and manual.prices == imported and unchanged.prices == already_million
    assert catalog.source_metadata["cost_usd_per_1m"] == metadata["cost_usd_per_1m"]
    assert catalog.source_metadata["fetched_at"] == "historical"
    assert catalog.source_metadata["imported_prices"][input_key] == rate("100", 1_000_000)
    assert manual_fields() == {input_key}
    assert old.version == 1 and old.multiplier_override == 0 and old.legacy_prices == {input_key: rate("0.1851")}
    for (line_id, key), prior in line_costs.items():
        current = resolve_mapping_cost(db, line_id, key)
        assert token_rate(current) == token_rate(prior)
        if key in independent or (line_id == old.id and key in old.legacy_cost_prices):
            assert current == prior
    comparisons = model_readiness.read_readiness_detail(db, catalog)["pricing_comparison"]
    cached = next(item for item in comparisons if item["dimension"] == "cached_input_tokens")
    primary_cost = next(item for item in cached["lines"] if item["mapping_id"] == str(primary.id))
    assert cached["sale"]["unit_size"] == 1_000_000 and primary_cost["cost"]["unit_size"] == 1000
    assert primary_cost["cost_for_sale_unit"] == "410.375" and primary_cost["gross_margin_credits"] == "-410.375"
    current = routing.resolve_candidates(db, **args, pricing_signature=expected[0].sale_signature)
    assert [q.mapping_id for q in current] == [q.mapping_id for q in expected]
    with pytest.raises(HTTPException, match="报价不可用"):
        routing.resolve_candidates(db, **{**args, "mapping_scope": {worse.id}}, pricing_signature=expected[0].sale_signature)
    assert payloads == (snapshot.context, frozen.billing_context, inflight.prices)
    assert all(event.policy_snapshot == prior for event, prior in historical)
    assert {row.id: (row.amount, row.balance_after) for row in db.scalars(
        select(CreditLedgerEntry).where(CreditLedgerEntry.id.in_(ledger)))} == ledger
    # 请求冻结等值售价线路的身份；迁移不改变已接纳的售价计量单位。
    frozen_prices = workspace.chat_attempt_prices(db, actor.id, same_legacy_binding.id, frozen_legacy.billing_context)
    assert frozen_prices[input_key]["unit_size"] == 1000
    other_prices = workspace.chat_attempt_prices(db, actor.id, other_legacy_binding.id, frozen_legacy.billing_context)
    assert other_prices[input_key]["unit_size"] == 1000

    record_calls(frozen_old, rounds - 1)
    assert settle(frozen_old) == before
    newer = begin(binding)
    record_calls(newer, rounds)
    assert settle(newer) == before


@pytest.mark.parametrize("raw", ["2147483.6471", "0.00000001"])
def test_unrepresentable_price_blocks_transaction_and_identifies_model(db, raw):
    key = "llm_input_tokens"
    db.add_all([CatalogModel(name="可迁移", source_key="p:valid", prices={key: rate("0.01")},
                             source_metadata={"source": "models.dev"}),
                CatalogModel(name="超界", source_key="p:overflow", prices={key: rate(raw)},
                             source_metadata={"source": "models.dev"})])
    db.commit()
    with pytest.raises(RuntimeError, match=r"p:overflow.*prices\.llm_input_tokens.*价格上限或四位小数"):
        with db.begin():
            migrate(db.connection())
    assert all(row.version == 1 and row.prices[key]["unit_size"] == 1000 for row in db.scalars(select(CatalogModel)))
