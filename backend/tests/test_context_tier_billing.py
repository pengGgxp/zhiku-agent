"""核对实际输入分档、冻结费率和两种结算开关。"""

from decimal import Decimal
from fractions import Fraction
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.billing import model_readiness, model_usage, workspace
from app.billing.admin_usage import read_usage_events
from app.billing.amounts import amount
from app.billing.catalog_prices import CHAT, public_prices
from app.billing.chat_usage import INPUT, OUTPUT, READ, context_input_tokens
from app.billing.credits import CreditError, authorization_hold, ensure_account, settle_shared_legacy_model
from app.model_catalog import providers, routing
from app.model_runtime import client as runtime
from app.models import CreditLedgerEntry, ModelCallUsage, ModelUsageRequest, SiteSearchSettings, UsageEvent
from app.search.billing import accrued, begin as begin_search
from app.search.web import SearchConfig
from test_cache_creation import FIVE, HOUR, WRITE, catalog, measured, rate, status


THRESHOLD = 272_000


def tiered(base, long, *, size=1_000_000, threshold=THRESHOLD):
    return {**rate(base, size), "context_tiers": [{"above_tokens": threshold, "credits_per_unit": str(long)}]}


def astra(model):
    model.sales_multiplier = Decimal(1)
    model.prices = {INPUT: tiered(8, 16), READ: tiered("0.4", "0.8"), OUTPUT: tiered(40, 60),
                    WRITE: tiered(10, 20), HOUR: tiered(20, 0)}
    model.cost_prices = {INPUT: tiered(4, 8), READ: tiered("0.2", "0.4"), OUTPUT: tiered(20, 30),
                         WRITE: tiered(5, 10), HOUR: tiered(10, 0)}


@pytest.mark.parametrize("metered", [True, False])
def test_astra_actual_input_boundary_mixed_rounds_frozen_and_idempotent(catalog, metered):
    db, account, model, (connection, _, primary), (_, backup, secondary), _ = catalog
    astra(model)
    request = uuid4()
    wallet = ensure_account(db, account)
    wallet.balance = Decimal(100)
    if metered:
        db.add(SiteSearchSettings(id=1, enabled=True))
        model_usage.start_request(db, account, account, request, primary.id, 1, model_id=model.id,
            search_config=SearchConfig(version=1, api_key="unused", prices={"web_search": {
                "unit": "calls", "unit_size": 1, "credits_per_unit": "0.1"}}))
        row = db.get(ModelUsageRequest, request)
    else:
        root = workspace.operation_snapshot(db, account, request, "model", provider_id=primary.id, model_id=model.id)
        authorization_hold(db, account, account, request, 1)
        row = root
    db.commit()
    # 准入后改售价和主线路倍率：售价仍冻结，成本按各轮实际尝试读取。
    model.prices = {k: tiered(99, 999) for k in model.prices}
    connection.default_multiplier = Decimal("0.5")
    db.commit()
    exact_total = Fraction()
    payloads = []
    for index, prompt in enumerate((THRESHOLD - 1, THRESHOLD, THRESHOLD + 1)):
        long = index == 2
        if long:
            backup.multiplier_override = Decimal(3)
            model.cost_prices = {**model.cost_prices, WRITE: tiered(7, 11)}
            db.commit()
        binding = secondary if long else primary
        output_units = 10_001
        usage = measured(ordinary=prompt - 61, read=11, write=50, five=20, hour=30, output=output_units)
        assert usage["prompt_tokens"] == prompt
        if long:
            # 缺总量时按普通、读、总写重建；写入总量不得和 TTL 重复相加。
            usage["prompt_tokens"] = None
        assert context_input_tokens(usage) == prompt
        if metered:
            call_id = model_usage.begin_call(db, request, status(binding))
            frozen = db.get(ModelCallUsage, call_id).prices
            model_usage.finish_call(db, request, call_id, usage, "completed")
            model_usage.finish_call(db, request, call_id, {**usage, "prompt_tokens": 1}, "completed")
        else:
            call = workspace.operation_snapshot(db, account, request, f"model:{index}", provider_id=binding.id,
                context=root.context, capabilities=tuple(CHAT))
            frozen = call.context["prices"]
            payload = {**usage, "provider_id": str(binding.id), "billing_snapshot_id": str(call.id)}
            payloads.extend([payload, dict(payload)] if long else [payload])
        assert frozen[INPUT]["credits_per_unit"] == "8"
        assert frozen[FIVE]["context_tiers"][0]["credits_per_unit"] == "20"
        assert frozen[FIVE]["cost_context_tiers"][0]["credits_per_unit"] == ("33" if long else "5")
        ordinary = prompt - (61 if metered else 50)
        exact_total += Fraction(ordinary * (16 if long else 8) + output_units * (60 if long else 40)
                                + 20 * (20 if long else 10) + (0 if long else 30 * 20), 1_000_000)
        if metered:
            exact_total += Fraction(11 * (8 if long else 4), 10_000_000)
            assert accrued(db, row) == exact_total

    model.cost_prices = {k: tiered(99, 999) for k in model.cost_prices}
    backup.multiplier_override = Decimal(9)
    if metered:
        # 余额只够已累计的模型用量，已耗长档费用必须阻止新搜索。
        wallet.balance = amount(exact_total) - 1
        db.flush()
        with pytest.raises(CreditError):
            begin_search(db, request, "web_search", "would-exceed-budget")
        wallet.balance = Decimal(99)
        def settle():
            return model_usage.finalize_request(db, request, "completed")
    else:
        def settle():
            return settle_shared_legacy_model(db, account, account, request, payloads, 1)
    for _ in range(2):
        assert settle() == amount(exact_total)
        db.commit()
    events = db.scalars(select(UsageEvent).where(UsageEvent.request_id == request)).all()
    assert len(events) == (15 if metered else 12)
    assert sum(e.credits for e in events) == amount(exact_total)
    assert len(db.scalars(select(CreditLedgerEntry).where(CreditLedgerEntry.kind == "usage_settlement")).all()) == 1
    for event in events:
        stored = event.policy_snapshot
        assert stored["context_input_tokens"] in (THRESHOLD - 1, THRESHOLD, THRESHOLD + 1)
        is_long = stored["context_input_tokens"] == THRESHOLD + 1
        expected_band = THRESHOLD if is_long else None
        assert stored["sale_context_above_tokens"] == stored["cost_context_above_tokens"] == expected_band
        if is_long and event.capability == HOUR:
            assert event.credits == 0 and stored["cost_credits"] == "0"
        if is_long and event.capability == FIVE:
            assert (stored["credits_per_unit"], stored["cost_credits_per_unit"], stored["cost_multiplier"]) == ("20", "33", "3")
            assert stored["gross_margin_credits"] == "-0.0003"
    items = read_usage_events(db, model_id=model.id)["items"]
    assert len(items) == len(events)
    assert all(item["settlement_status"] == "settled" for item in items)
    assert {item["sale_context_above_tokens"] for item in items} == {None, THRESHOLD}


@pytest.mark.parametrize("metered", [True, False])
def test_context_rates_ignore_estimated_input_but_keep_base_usage(catalog, metered, monkeypatch):
    db, account, model, (connection, _, primary), _, _ = catalog
    astra(model)
    connection.default_multiplier = Decimal(1)
    wallet = ensure_account(db, account)
    wallet.balance = Decimal(100)
    request = uuid4()
    if metered:
        model_usage.start_request(db, account, account, request, primary.id, 1, model_id=model.id)
    else:
        root = workspace.operation_snapshot(db, account, request, "model", provider_id=primary.id, model_id=model.id)
        authorization_hold(db, account, account, request, 1)
    assert wallet.balance == 99

    # 选用与账单精度整除的用量，独立核对每项单价与总额。
    prompt, output = THRESHOLD + 1_000, 25_000
    messages = [{"role": "user", "content": "合成输入"}]
    monkeypatch.setattr(runtime, "estimate_tokens", lambda items: prompt if "messages" in items[0] else output)
    cases = [
        (None, "estimate", ["input", "output"], prompt, None, (8, 40), (4, 20)),
        ({"completion_tokens": output}, "mixed", ["input"], prompt, None, (8, 40), (4, 20)),
        ({"prompt_tokens": prompt}, "mixed", ["output"], prompt, prompt, (16, 60), (8, 30)),
        ({"prompt_tokens": 0}, "mixed", ["output"], 0, 0, (8, 40), (4, 20)),
    ]
    payloads, expected = [], {}
    expected_total = Decimal(0)
    for index, (reported, source, estimated, input_units, context, sale, cost) in enumerate(cases):
        usage = runtime.measured_usage(runtime._parse_usage(reported), messages, {})
        assert usage["source"] == source and usage["estimated_fields"] == estimated
        assert usage["prompt_tokens"] == input_units and context_input_tokens(usage) == context
        if metered:
            call_id = model_usage.begin_call(db, request, status(primary))
            model_usage.finish_call(db, request, call_id, usage, "completed")
        else:
            call = workspace.operation_snapshot(db, account, request, f"model:{index}", provider_id=primary.id,
                context=root.context, capabilities=tuple(CHAT))
            payloads.append({**usage, "billing_snapshot_id": str(call.id)})
        band = THRESHOLD if context == prompt else None
        for capability, units, sale_rate, cost_rate in zip((INPUT, OUTPUT), (input_units, output), sale, cost):
            credits = Decimal(sale_rate * units) / 1_000_000
            expected_total += credits
            expected[index, capability] = (units, context, band, str(sale_rate), str(cost_rate), credits,
                Decimal(cost_rate * units) / 1_000_000)

    if metered:
        assert accrued(db, db.get(ModelUsageRequest, request)) == Fraction(expected_total)
        def settle():
            return model_usage.finalize_request(db, request, "completed")
    else:
        def settle():
            return settle_shared_legacy_model(db, account, account, request, payloads, 1)

    for _ in range(2):
        assert settle() == expected_total
        db.commit()
    events = db.scalars(select(UsageEvent).where(UsageEvent.request_id == request)).all()
    assert len(events) == len(expected)
    for event in events:
        price = event.policy_snapshot
        assert price["sale_context_above_tokens"] == price["cost_context_above_tokens"]
        assert (event.units, price["context_input_tokens"], price["sale_context_above_tokens"],
                price["credits_per_unit"], price["cost_credits_per_unit"], event.credits,
                Decimal(price["cost_credits"])) == expected[event.metadata_json["round"], event.capability]
    assert wallet.balance == 100 - expected_total
    ledger = db.scalars(select(CreditLedgerEntry)).all()
    assert {row.kind: row.amount for row in ledger if row.kind.startswith("usage_")} == {
        "usage_hold": -1, "usage_hold_release": 1, "usage_settlement": -expected_total}
    assert sum(row.kind == "usage_settlement" for row in ledger) == 1


def test_context_band_provenance_without_normalized_total():
    # 旧实测回执仍可从互斥数量重建；来源已标估算的旧回执则不可分档。
    usage = {"input_tokens": THRESHOLD, "cached_input_tokens": 1}
    assert context_input_tokens(usage) == THRESHOLD + 1
    assert context_input_tokens({**usage, "source": "estimate"}) is None
    assert context_input_tokens({**usage, "source": "mixed", "estimated_fields": ["input"]}) is None


def test_routing_and_admission_compare_full_tier_schedules(catalog, monkeypatch):
    db, account, model, (_, primary, binding), (_, equal, _), (_, different, _) = catalog
    astra(model)
    for mapping in (primary, equal, different):
        mapping.published = True
    # 相同每 Token 收费可使用不同的计量单位量及无价格变化的额外阈值。
    copied = {key: tiered(Decimal(row["credits_per_unit"]) / 1000,
                         Decimal(row["context_tiers"][0]["credits_per_unit"]) / 1000, size=1000)
              for key, row in model.prices.items()}
    copied[INPUT]["context_tiers"].insert(0, {"above_tokens": 10, "credits_per_unit": "0.008"})
    equal.legacy_prices = copied
    different.legacy_prices = {INPUT: tiered(8, 16, threshold=THRESHOLD + 1)}
    db.commit()
    monkeypatch.setattr(providers, "_decrypt_api_key", lambda value: value)
    kwargs = {"account_id": account, "model_id": model.id, "capability": "chat"}
    reference = routing.resolve_candidates(db, **kwargs, preferred_mapping_id=primary.id)[0]
    candidates = routing.resolve_candidates(db, **kwargs, pricing_signature=reference.sale_signature)
    assert {line.mapping_id for line in candidates} == {primary.id, equal.id}
    holder = workspace.context_for_workspace(db, account)
    workspace.chat_admission_prices(db, account, binding.id, holder, model_id=model.id)
    assert set(holder["chat_compatible_mapping_ids"]) == {str(primary.id), str(equal.id)}


def test_pricing_comparison_tracks_union_and_highest_context_band(catalog):
    _, _, model, (connection, mapping, _), _, _ = catalog
    astra(model)
    model.cost_prices = {**model.cost_prices, WRITE: tiered(5, 10, threshold=300_000)}
    draft = {**model.prices, WRITE: {**tiered(10, 20), "context_tiers": [
        *tiered(10, 20)["context_tiers"], {"above_tokens": 400_000, "credits_per_unit": "30"}]}}
    line = model_readiness.Line(mapping, connection, {"chat": None}, {})
    view = model_readiness.pricing_comparison(model, [line], proposed_prices=draft)
    comparison = next(row for row in view if row["dimension"] == CHAT[FIVE])
    assert [tier["above_tokens"] for tier in comparison["sale"]["context_tiers"]] == [272_000, 400_000]
    rows = comparison["lines"][0]["context_tiers"]
    assert [(row["above_tokens"], row["sale"]["credits_per_unit"], row["cost_for_sale_unit"],
             row["gross_margin_credits"]) for row in rows] == [
                 (272_000, "20", "7.5", "12.5"), (300_000, "20", "15", "5"), (400_000, "30", "15", "15")]
    quotes = public_prices(model, 125, mapping=mapping)["chat"]
    assert quotes[CHAT[READ]]["context_tiers"][0]["credits_per_unit"] == "1"
    assert quotes[CHAT[FIVE]]["context_tiers"][0]["credits_per_unit"] == "25"
