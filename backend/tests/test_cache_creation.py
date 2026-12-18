"""用真实费率、累积协议回执和隔离数据库核对缓存写入账。"""

from decimal import Decimal
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.billing import model_readiness, model_usage, workspace
from app.billing.admin_usage import read_usage_events, usage_totals
from app.billing.catalog_prices import CACHE_CREATION, CHAT, LEGACY_CHAT, public_prices, resolve_mapping_cost
from app.billing.chat_usage import INPUT, OUTPUT, READ, billable_parts
from app.billing.credits import authorization_hold, ensure_account, settle_shared_legacy_model
from app.infra.db import Base
from app.model_runtime import native, responses
from app.model_runtime.client import _parse_usage, measured_usage, merge_stream_usage
from app.models import (BillingSnapshot, CatalogModel, CreditLedgerEntry, LLMProviderConfig, ModelBillingSettings,
                        ModelCallUsage, ModelConnection, ModelUsageRequest, SiteModelProvider, UsageEvent, User)
from app.search.billing import accrued

WRITE, FIVE, HOUR = CACHE_CREATION


def rate(credits, unit_size=1000):
    return {"unit": "tokens", "unit_size": unit_size, "credits_per_unit": str(credits), "enabled": True}


def measured(*, ordinary=40, read=10, write=50, five=30, hour=20, output=10):
    usage = {"input_tokens": ordinary, "output_tokens": output, "cache_read_input_tokens": read,
             "cache_creation_input_tokens": write,
             "cache_creation": {"ephemeral_5m_input_tokens": five, "ephemeral_1h_input_tokens": hour}}
    return measured_usage(native.anthropic_usage(usage), [], {})


def test_messages_breakdown_preserves_missing_explicit_zero_and_default():
    assert dict(billable_parts(measured(), CHAT)) == {INPUT: 40, READ: 10, FIVE: 30, HOUR: 20, OUTPUT: 10}
    partial = measured(write=50, five=30, hour=None)
    assert partial["cache_creation_1h_input_tokens"] is None and partial["prompt_tokens"] == 100
    assert dict(billable_parts(partial, CHAT)) == {INPUT: 40, READ: 10, WRITE: 20, FIVE: 30, OUTPUT: 10}
    missing = measured(write=None, five=None, hour=None, read=None)
    assert missing["cache_status"] == missing["cache_creation_status"] == "missing"
    assert dict(billable_parts(missing, CHAT)) == {INPUT: 40, OUTPUT: 10}
    zero = measured(write=0, five=None, hour=None, read=0)
    assert zero["cache_status"] == zero["cache_creation_status"] == "reported"
    assert dict(billable_parts(zero, CHAT)) == {INPUT: 40, READ: 0, WRITE: 0, OUTPUT: 10}
    tiers_only = measured(write=None)
    assert tiers_only["cache_creation_input_tokens"] is None and tiers_only["prompt_tokens"] == 100
    assert dict(billable_parts(tiers_only, CHAT)) == {INPUT: 40, READ: 10, FIVE: 30, HOUR: 20, OUTPUT: 10}
    conflict = measured(write=48)
    assert "conflicting_cache_creation_breakdown" in conflict["diagnostics"]
    assert dict(billable_parts(conflict, CHAT)) == {INPUT: 40, READ: 10, WRITE: 48, OUTPUT: 10}


def test_inclusive_and_exclusive_protocols_do_not_double_bill():
    raw = {"prompt_tokens": 100, "completion_tokens": 5,
           "prompt_tokens_details": {"cached_tokens": 20, "cache_write_tokens": 30},
           "cache_creation_input_tokens": 500}
    for usage in (_parse_usage(raw), responses.usage({"input_tokens": 100, "output_tokens": 5,
                                                     "input_tokens_details": raw["prompt_tokens_details"]})):
        assert dict(billable_parts(usage.measured(), CHAT)) == {INPUT: 50, READ: 20, WRITE: 30, OUTPUT: 5}
        assert usage.cache_creation_5m_input_tokens is None and usage.cache_creation_1h_input_tokens is None
    conflicting = _parse_usage({**raw, "prompt_tokens_details": {"cached_tokens": 80, "cache_write_tokens": 30}})
    assert conflicting.diagnostics == ("overlapping_cache_usage",)
    assert dict(billable_parts(conflicting.measured(), CHAT)) == {INPUT: 100, OUTPUT: 5}
    gemini = SimpleNamespace(config=SimpleNamespace(api_protocol="gemini"), last_usage=None)
    native.observe_usage(gemini, {"usageMetadata": {"promptTokenCount": 100, "cachedContentTokenCount": 20,
        "cacheCreationTokenCount": 50, "candidatesTokenCount": 5, "thoughtsTokenCount": 7}})
    assert dict(billable_parts(gemini.last_usage.measured(), CHAT)) == {INPUT: 80, READ: 20, OUTPUT: 12}


def test_stream_usage_is_cumulative_and_does_not_invent_ttl():
    provider = SimpleNamespace(config=SimpleNamespace(api_protocol="anthropic"), last_usage=None)
    state = native.NativeStream(provider)

    def feed(event_type, **kwargs):
        return list(state.feed({"type": event_type, **kwargs}))

    feed("message_start", message={"usage": {"input_tokens": 40, "cache_read_input_tokens": 10,
        "cache_creation_input_tokens": 50, "cache_creation": {"ephemeral_5m_input_tokens": 30}, "output_tokens": 1}})
    assert dict(billable_parts(provider.last_usage.measured(), CHAT))[WRITE] == 20
    feed("content_block_start", index=0, content_block={"type": "text", "text": "ok"})
    feed("message_delta", delta={"stop_reason": "end_turn"}, usage={"output_tokens": 5,
        "cache_creation": {"ephemeral_1h_input_tokens": 20}})
    feed("message_delta", delta={}, usage={"output_tokens": 10})
    feed("message_stop")
    assert dict(billable_parts(state.finish().usage.measured(), CHAT)) == {
        INPUT: 40, READ: 10, FIVE: 30, HOUR: 20, OUTPUT: 10}
    first = _parse_usage({"prompt_tokens": 100,
        "prompt_tokens_details": {"cached_tokens": 20, "cache_write_tokens": 30}})
    last = _parse_usage({"completion_tokens": 9})
    assert dict(billable_parts(merge_stream_usage(first, last).measured(), CHAT)) == {
        INPUT: 50, READ: 20, WRITE: 30, OUTPUT: 9}
    changed = _parse_usage({"prompt_tokens": 110, "completion_tokens": 10})
    assert merge_stream_usage(first, changed).cached_input_tokens is None


@pytest.fixture
def catalog():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        user = User(name="测试", email="cache@example.test")
        model = CatalogModel(name="缓存测试", capabilities=["chat"], sales_multiplier=Decimal(2),
            prices={INPUT: rate(1), READ: rate(0.5), WRITE: rate(3), FIVE: rate(0), OUTPUT: rate(1)},
            cost_prices={INPUT: rate(2), WRITE: rate(1), HOUR: rate(0)})
        db.add_all([user, model, ModelBillingSettings(id=1, enabled=True, shared_pricing_enabled=True)])
        db.flush()
        ensure_account(db, user.id, initial=1)

        def line(name, *, factor, override=None, **extra):
            conn = ModelConnection(name=name, base_url="http://localhost:1", encrypted_api_key="fake-key",
                                   enabled=True, default_multiplier=Decimal(factor))
            db.add(conn)
            db.flush()
            mapping = SiteModelProvider(name=name, key=name, connection_id=conn.id, model_id=model.id, model=name,
                enabled=True, multiplier_override=override, **extra)
            db.add(mapping)
            db.flush()
            binding = LLMProviderConfig(account_id=user.id, name=name, key=name, model=name, base_url="",
                                       encrypted_api_key="", enabled=True, site_provider_id=mapping.id)
            db.add(binding)
            db.flush()
            return conn, mapping, binding

        primary = line("primary", factor="1.5")
        backup = line("backup", factor="5", override=Decimal(2))
        incompatible = line("incompatible", factor="1", legacy_prices={HOUR: rate(20)})
        db.commit()
        yield db, user.id, model, primary, backup, incompatible
    engine.dispose()


def test_public_sale_and_readiness_cost_inheritance(catalog):
    db, _, model, (connection, mapping, _), (_, backup, _), _ = catalog
    quotes = public_prices(model, 125, mapping=mapping)["chat"]
    assert quotes[CHAT[FIVE]]["credits_per_unit"] == "0"
    assert "inherited_from" not in quotes[CHAT[FIVE]]
    assert quotes[CHAT[HOUR]]["credits_per_unit"] == "7.5"
    assert quotes[CHAT[HOUR]]["inherited_from"] == CHAT[WRITE]
    assert "cost_credits_per_unit" not in quotes[CHAT[HOUR]]
    assert resolve_mapping_cost(db, mapping.id, FIVE)["cost_credits_per_unit"] == "1.5"
    assert resolve_mapping_cost(db, backup.id, FIVE)["cost_credits_per_unit"] == "2"
    assert resolve_mapping_cost(db, mapping.id, HOUR)["cost_credits_per_unit"] == "0"
    line = model_readiness.Line(mapping, connection, {"chat": None}, {})
    prices = {INPUT: rate(4), OUTPUT: rate(2)}
    comparisons = model_readiness.pricing_comparison(model, [line], proposed_prices=prices,
                                                      proposed_cost_prices={INPUT: rate(3)})
    five = next(row for row in comparisons if row["dimension"] == CHAT[FIVE])
    assert five["sale"]["inherited_from"] == CHAT[INPUT]
    assert five["lines"][0]["cost"]["inherited_from"] == CHAT[WRITE]
    assert five["lines"][0]["after_cost"] == {"unit": "tokens", "unit_size": 1000,
        "credits_per_unit": "4.5", "inherited_from": CHAT[INPUT]}
    model.cost_prices = {}
    model.prices = {INPUT: rate(4), OUTPUT: rate(2)}
    assert resolve_mapping_cost(db, mapping.id, FIVE)["cost_credits_per_unit"] == "6"
    inherited = public_prices(model, mapping=mapping)["chat"]
    assert inherited[CHAT[READ]]["inherited_from"] == CHAT[INPUT]
    assert inherited[CHAT[READ]]["credits_per_unit"] == "8"


def status(binding):
    return SimpleNamespace(status=SimpleNamespace(provider_id=str(binding.id), provider_key=binding.key, model=binding.model))


@pytest.mark.parametrize("legacy_admission", [False, True])
def test_precise_two_rounds_freeze_actual_costs_separately_and_reconcile_once(catalog, legacy_admission):
    db, account, model, (conn, primary, binding), (_, backup, second), (_, _, invalid_binding) = catalog
    request_id = uuid4()
    model_usage.start_request(db, account, account, request_id, binding.id, 1, model_id=model.id)
    db.commit()
    row = db.get(ModelUsageRequest, request_id)
    assert row.hold == 1 and ensure_account(db, account).balance == 0
    assert set(row.billing_context["model_prices"]) == set(CHAT)
    assert set(row.billing_context["chat_compatible_mapping_ids"]) == {str(primary.id), str(backup.id)}
    assert "chat_mapping_costs" not in row.billing_context
    if legacy_admission:
        prior = dict(row.billing_context)
        routes = prior.pop("chat_compatible_mapping_ids")
        prior["chat_mapping_costs"] = {key: {FIVE: {"cost_credits_per_unit": "999"}} for key in routes}
        row.billing_context = prior
    conn.default_multiplier = Decimal("0.5")
    model.prices = {INPUT: rate(100), OUTPUT: rate(100)}
    model.cost_prices = {WRITE: rate(2), HOUR: rate(0)}
    db.commit()
    with pytest.raises(HTTPException, match="未包含在本次计费快照"):
        model_usage.begin_call(db, request_id, status(invalid_binding))
    first = model_usage.begin_call(db, request_id, status(binding))
    model_usage.finish_call(db, request_id, first, measured(), "completed")
    model_usage.finish_call(db, request_id, first, measured(write=700), "completed")
    conn.default_multiplier = Decimal("7")
    backup.multiplier_override = Decimal("0.25")
    model.cost_prices = {WRITE: rate(4), FIVE: rate(9), HOUR: rate(9)}
    db.commit()
    last = model_usage.begin_call(db, request_id, status(second))
    model_usage.finish_call(db, request_id, last, measured(write=8, five=None, hour=None, read=None), "completed")
    backup.multiplier_override = Decimal(8)
    model.cost_prices = {WRITE: rate(50)}
    db.commit()
    assert accrued(db, row) == Decimal("0.378")
    for _ in range(2):
        assert model_usage.finalize_request(db, request_id, "completed") == Decimal("0.378")
        db.commit()
    events = db.scalars(select(UsageEvent).where(UsageEvent.request_id == request_id)).all()
    five = next(event for event in events if event.capability == FIVE)
    hour = next(event for event in events if event.capability == HOUR)
    default = next(event for event in events if event.capability == WRITE)
    assert (five.units, five.credits, five.policy_snapshot["cost_credits"], five.policy_snapshot["gross_margin_credits"]) == (
        30, 0, "0.03", "-0.03")
    assert five.policy_snapshot["cost_multiplier"] == "0.5"
    assert hour.policy_snapshot["cost_credits"] == "0"
    assert (default.units, default.credits, default.policy_snapshot["cost_credits"]) == (8, Decimal("0.048"), "0.008")
    assert default.policy_snapshot["cost_multiplier"] == "0.25"
    charges = db.scalars(select(CreditLedgerEntry).where(CreditLedgerEntry.kind == "usage_settlement")).all()
    assert len(charges) == 1 and charges[0].amount == -sum(event.credits for event in events)
    assert ensure_account(db, account).balance == Decimal("0.622")
    report = read_usage_events(db, model_id=model.id)["items"]
    assert all(item["settlement_status"] == "settled" for item in report)
    assert next(item for item in report if item["capability"] == WRITE)["mapping_id"] == str(backup.id)
    totals, _ = usage_totals(db, model_id=model.id)
    assert totals["model_calls"] == 2


@pytest.mark.parametrize("old", [False, True])
def test_disabled_and_historic_meter_do_not_change_old_read_gate(catalog, old):
    db, account, model, (connection, _, binding), _, _ = catalog
    request_id = uuid4()
    head = workspace.operation_snapshot(db, account, request_id, "model", capabilities=LEGACY_CHAT,
                                        provider_id=binding.id, model_id=model.id)
    if old:
        prior = {key: value for key, value in head.context.items() if key != "chat_compatible_mapping_ids"}
        for field in ("model_prices", "prices"):
            prior[field] = {key: prior[field][key] for key in LEGACY_CHAT}
        head.context = prior
    authorization_hold(db, account, account, request_id, 1)
    connection.default_multiplier = Decimal("0.5")
    db.flush()
    prices = workspace.resolve_prices(db, account, tuple(head.context["model_prices"]), binding.id, context=head.context)
    snap = BillingSnapshot(account_id=account, request_id=request_id, event_key="model:0", context={
                           **head.context, "prices": prices})
    db.add(snap)
    db.flush()
    connection.default_multiplier = Decimal(9)
    payload = {**measured(), "billing_snapshot_id": str(snap.id), "provider_id": str(binding.id)}
    expected = Decimal("0.22" if old else "0.24")
    for _ in range(2):
        assert settle_shared_legacy_model(db, account, account, request_id, [payload], 1) == expected
        db.commit()
    events = {event.capability: event.units for event in db.scalars(select(UsageEvent))}
    assert events == ({INPUT: 100, OUTPUT: 10} if old else {INPUT: 50, FIVE: 30, HOUR: 20, OUTPUT: 10})
    assert {event.policy_snapshot["cost_multiplier"] for event in db.scalars(select(UsageEvent))} == {"0.5"}


def test_old_precise_frozen_prices_fold_write_into_input(catalog):
    db, account, model, (_, _, binding), _, _ = catalog
    request_id = uuid4()
    model_usage.start_request(db, account, account, request_id, binding.id, 1, model_id=model.id)
    row = db.get(ModelUsageRequest, request_id)
    config = {key: value for key, value in row.billing_context.items() if key != "chat_compatible_mapping_ids"}
    config["model_prices"] = {key: config["model_prices"][key] for key in LEGACY_CHAT}
    row.billing_context = config
    db.flush()
    identifier = model_usage.begin_call(db, request_id, status(binding))
    assert tuple(db.get(ModelCallUsage, identifier).prices) == LEGACY_CHAT
    model_usage.finish_call(db, request_id, identifier, measured(), "completed")
    assert model_usage.finalize_request(db, request_id, "completed") == Decimal("0.21")
    assert {event.capability: event.units for event in db.scalars(select(UsageEvent))} == {
        INPUT: 90, READ: 10, OUTPUT: 10}


def test_inherited_cache_split_does_not_round_each_segment(catalog):
    db, account, model, (_, _, binding), _, _ = catalog
    model.prices = {INPUT: rate(1, 100000), OUTPUT: rate(0)}
    model.sales_multiplier = Decimal(1)
    charges = []
    for metered in (True, False):
        request = uuid4()
        usage = measured(ordinary=3, read=2, write=6, five=3, hour=3, output=0)
        if metered:
            model_usage.start_request(db, account, account, request, binding.id, 0, model_id=model.id)
            identifier = model_usage.begin_call(db, request, status(binding))
            model_usage.finish_call(db, request, identifier, usage, "completed")
            charges.append(model_usage.finalize_request(db, request, "completed"))
        else:
            workspace.operation_snapshot(db, account, request, "model", capabilities=LEGACY_CHAT,
                                         provider_id=binding.id, model_id=model.id)
            head = db.scalar(select(BillingSnapshot).where(BillingSnapshot.request_id == request))
            snap = workspace.operation_snapshot(db, account, request, "model:0",
                capabilities=tuple(CHAT), provider_id=binding.id, context=head.context)
            charges.append(settle_shared_legacy_model(db, account, account, request,
                [{**usage, "billing_snapshot_id": str(snap.id), "provider_id": str(binding.id)}], 0))
    # 11 Token × 0.00001 = 0.00011，按请求只实际落账一次精度。
    assert charges == [Decimal("0.0001"), Decimal("0.0001")]
