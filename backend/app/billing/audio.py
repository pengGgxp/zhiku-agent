"""音频按请求冻结报价，按计量项记录明细，合计只结算一次。"""
from decimal import Decimal
from uuid import UUID, uuid5

from fastapi import HTTPException
from sqlalchemy import select

from app.billing.amounts import allocate, amount, exact_charge
from app.billing.catalog_prices import margin_fields, resolve_mapping_cost
from app.billing.credits import _entry, authorization_hold, authorization_hold_amount, ensure_account, release_hold
from app.billing.model_usage import settle_pending
from app.billing.workspace import multiplier
from app.model_catalog.audio import AUDIO
from app.model_catalog.routing import resolve_candidates
from app.models import BillingSnapshot, ModelUsageRequest, UsageEvent


def measured_units(usage, *, track_ms=None, reference=False):
    """按已确认的歌曲首数、参考类型和各轨时长转换计量项。"""
    values = dict(usage)
    if track_ms is not None:
        track_ms = list(track_ms)
        if "tracks:ms" in values or any(type(value) is not int or value < 0 for value in track_ms):
            raise ValueError("分轨时长无效")
        values["tracks:ms"] = sum(track_ms)
    if "songs" in values:
        if values.keys() & {"reference:songs", "plain:songs"}:
            raise ValueError("歌曲数量重复")
        values["reference:songs" if reference else "plain:songs"] = values.pop("songs")
    return values


def _parts(context, usage):
    prices = context["prices"]
    if not usage.keys() <= prices.keys() or any(
            type(value) is not int or not 0 <= value <= 2_147_483_647 for value in usage.values()):
        raise ValueError("音频用量无效或缺少对应计量项的报价")
    return [0 if prices[key].get("cost_only") else exact_charge(count, prices[key]) * multiplier(context)
            for key, count in usage.items()]


def _snapshot(db, account_id, request_id):
    return db.scalar(select(BillingSnapshot).where(BillingSnapshot.account_id == account_id,
        BillingSnapshot.request_id == request_id, BillingSnapshot.event_key == "audio")
        .with_for_update().execution_options(populate_existing=True))


def reserve_audio(db, account_id, actor_id, request_id, model_id, capability, estimate=None):
    """按账号授权选线，冻结每个计量项的售价和线路成本。"""
    if capability not in AUDIO:
        raise ValueError("不支持的音频能力")
    ensure_account(db, account_id)
    identity = {"model_id": str(model_id), "capability": capability, "actor_id": str(actor_id)}
    existing = _snapshot(db, account_id, request_id)
    if existing:
        if existing.context["identity"] != identity:
            raise HTTPException(409, "音频请求已用于其他操作")
        return existing
    route = resolve_candidates(db, account_id=account_id, model_id=model_id, capability=capability)[0]
    sale = route.sale_quote
    cost = resolve_mapping_cost(db, route.mapping_id, capability)
    sales = {spec["key"]: spec for spec in sale["specs"]}
    costs = {spec["key"]: spec for spec in cost.get("specs", [])}
    common = {name: value for name, value in sale.items() if name != "specs"}
    common.update({name: value for name, value in cost.items()
                   if name.startswith(("cost_", "mapping_", "connection_"))})
    prices = {}
    for key in sorted(sales.keys() | costs.keys()):
        spec, expense = sales.get(key, {}), costs.get(key, {})
        prices[key] = {**common, "unit": key, "spec_key": key, "cost_only": key not in sales,
            "unit_size": spec.get("unit_size", expense.get("unit_size")),
            "credits_per_unit": spec.get("credits_per_unit"), "sale_credits_per_unit": spec.get("credits_per_unit"),
            "cost_unit": key, "cost_unit_size": expense.get("unit_size"),
            "cost_credits_per_unit": expense.get("credits_per_unit")}
    context = {"identity": identity, "prices": prices, "multiplier_percent": sale["account_multiplier_percent"]}
    estimate = estimate or {}
    hold = amount(sum(_parts(context, estimate)))
    if sales.keys().isdisjoint(estimate) and any(Decimal(spec["credits_per_unit"]) > 0 for spec in sales.values()):
        hold = authorization_hold_amount()
    settle_pending(db, account_id, hold)
    operation_id = uuid5(request_id, f"audio:{account_id}")
    if hold:
        authorization_hold(db, account_id, actor_id, operation_id, hold)
    snapshot = BillingSnapshot(account_id=account_id, request_id=request_id, event_key="audio",
                               context={**context, "hold": str(hold)})
    db.add(snapshot)
    db.flush()
    return snapshot


def release_audio_reservation(db, account_id, request_id):
    """无回执时只退回预占，不将未知用量记为零；迟到的回执仍按原报价结算。"""
    ensure_account(db, account_id)
    snapshot = _snapshot(db, account_id, request_id)
    if snapshot and snapshot.status != "complete":
        hold = Decimal(snapshot.context["hold"])
        if hold:
            release_hold(db, account_id, UUID(snapshot.context["identity"]["actor_id"]),
                         uuid5(request_id, f"audio:{account_id}"), hold)


def settle_audio(db, account_id, request_id, usage):
    """按最终回执结算，部分成功只提交有效用量，确认无消耗时传空字典。"""
    account = ensure_account(db, account_id)
    snapshot = _snapshot(db, account_id, request_id)
    if not snapshot:
        raise HTTPException(404, "未找到音频计费快照")
    context = snapshot.context
    usage = dict(sorted(usage.items()))
    total, allocations = allocate(_parts(context, usage))
    if snapshot.status == "complete":
        if context["usage"] != usage:
            raise HTTPException(409, "音频结算回执与原记录不符")
        return total
    identity = context["identity"]
    actor_id = UUID(identity["actor_id"])
    operation_id = uuid5(request_id, f"audio:{account_id}")
    hold = Decimal(context["hold"])
    if hold:
        release_hold(db, account_id, actor_id, operation_id, hold)
    pending = total > account.balance
    prices = context["prices"]
    cost_only = {key: count for key, count in usage.items() if prices[key].get("cost_only")}
    metadata = {"capability": identity["capability"], "model_id": identity["model_id"],
                "request_id": str(request_id), "meters": {k: v for k, v in usage.items() if k not in cost_only}}
    if pending:
        db.add(ModelUsageRequest(request_id=operation_id, account_id=account_id, actor_user_id=actor_id,
            hold=0, credits=total, status="pending", formula_version="catalog_usage_v1",
            billing_context={"usage": metadata, "cost_meters": cost_only}))
    elif total:
        _entry(db, account, actor_user_id=actor_id, amount=-total, kind="usage_settlement",
               idempotency_key=f"catalog:{operation_id}:charge", metadata=metadata)
    cost_reported = any(prices[key]["cost_credits_per_unit"] is not None for key in usage)
    for (key, units), credits in zip(usage.items(), allocations):
        price = prices[key]
        # 独立成本已单列时，销售项不再分摊成本；缺少成本回执时保留未知。
        margin = margin_fields(price, units, credits)
        if cost_reported and price["cost_credits_per_unit"] is None:
            margin = {"cost_credits": "0", "gross_margin_credits": str(credits)}
        db.add(UsageEvent(account_id=account_id, actor_user_id=actor_id, request_id=request_id,
            capability=identity["capability"], units=units, credits=credits, policy_version=price["version"],
            policy_snapshot={**price, "formula_version": "catalog_usage_v1",
                "multiplier_percent": context["multiplier_percent"], **margin},
            idempotency_key=f"audio:{operation_id}:{key}",
            metadata_json={"settlement_id": str(operation_id)} if pending else {}))
    snapshot.context = {**context, "usage": usage}
    snapshot.status = "complete"
    db.flush()
    return total
