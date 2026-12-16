"""知识库管理模型的价格快照和实测用量结算。"""

from decimal import Decimal
from uuid import uuid5

from fastapi import HTTPException
from sqlalchemy import select

from app.billing.credits import authorization_hold, authorization_hold_amount, release_embedding_hold
from app.billing.model_usage import settle_pending
from app.models import BillingSnapshot


def reserve_call(db, account_id, actor_id, request_id, capability, key, *, model_id, mapping_id, attempt_id=None):
    from app.billing.workspace import operation_snapshot

    snapshot = operation_snapshot(db, account_id, request_id, key, capabilities=(capability,),
                                  mapping_id=mapping_id, model_id=model_id)
    price = snapshot.context["prices"][capability]
    billing_id = uuid5(attempt_id or request_id, key)
    if price["unit"] != "free" and Decimal(str(price["credits_per_unit"])) > 0:
        hold = authorization_hold_amount()
        settle_pending(db, account_id, hold)
        authorization_hold(db, account_id, actor_id, billing_id, hold)
    snapshot.status = "running"
    return snapshot, billing_id


def reserve_rerank(db, account_id, actor_id, request_id, quotes):
    """冻结同一标准模型的售价和候选成本，后续换线不重新报价或授权。"""
    from app.billing.catalog_prices import resolve_mapping_cost

    primary = quotes[0]
    reservation = reserve_call(db, account_id, actor_id, request_id, "rerank", "rerank",
                               model_id=primary.model_id, mapping_id=primary.mapping_id)
    snapshot, _ = reservation
    sale = snapshot.context["prices"]["rerank"]
    # 路由与授权之间若改了售价或主线路配置，不发送任何请求。
    if any(primary.sale_quote[key] != sale[key] for key in (
        "unit", "unit_size", "credits_per_unit", "account_multiplier_percent", "model_version",
    )):
        raise HTTPException(503, "重排模型报价已变化")
    eligible, costs = [], {}
    for quote in quotes:
        if quote.model_id != primary.model_id or quote.sale_signature != primary.sale_signature:
            continue
        try:
            cost = sale if quote is primary else resolve_mapping_cost(db, quote.mapping_id, "rerank")
        except HTTPException:
            continue
        if (cost["mapping_version"], cost["connection_id"], cost["connection_version"]) != (
            quote.mapping_version, str(quote.connection_id), quote.connection_version,
        ):
            continue
        eligible.append(quote)
        costs[quote.mapping_id] = {field: cost[field] for field in (
            "cost_credits_per_unit", "cost_unit", "cost_unit_size", "cost_multiplier",
            "mapping_id", "mapping_version", "connection_id", "connection_version",
        )}
    if not eligible or eligible[0] is not primary:
        raise HTTPException(503, "重排主线路配置已变化")
    # 与在途状态一并提交，只保留真正通过报价和版本核对的主备线路。
    snapshot.context = {**snapshot.context,
                        "rerank_candidate_mapping_ids": [str(quote.mapping_id) for quote in eligible]}
    return reservation, eligible, costs


def record_rerank_attempts(reservation, attempts, actual_cost=None):
    """只记录内部线路标识和结果；成功时用实际线路成本覆盖主线路成本。"""
    snapshot, _ = reservation
    context = {**snapshot.context, "rerank_attempts": list(attempts)}
    if actual_cost is not None:
        context["prices"] = {**context["prices"], "rerank": {**context["prices"]["rerank"], **actual_cost}}
    snapshot.context = context


def settle_measured(db, account_id, actor_id, request_id, capability, reservation, tokens, key, *, metadata):
    from app.billing.credits import settle_catalog_usage

    snapshot, billing_id = reservation
    unit = snapshot.context["prices"][capability]["unit"]
    release_embedding_hold(db, account_id, billing_id)
    if unit == "tokens" and tokens is None:
        snapshot.status = "usage_missing"
        return False
    units = tokens if unit == "tokens" else 1
    settle_catalog_usage(db, account_id, actor_id, request_id, capability, units, snapshot,
                         f"usage:{request_id}:{key}", metadata=metadata, hold=0)
    return True


def abort_call(db, account_id, reservation, *, uncertain):
    snapshot, billing_id = reservation
    release_embedding_hold(db, account_id, billing_id)
    snapshot.status = "outcome_unknown" if uncertain else "rejected"


def reconcile_interrupted_embedding(db, account_id, metering_id, job_id, *, uncertain):
    """恢复 Worker 遗留的托管调用授权，不重复提交结果未知的批次。"""
    snapshots = db.scalars(select(BillingSnapshot).where(
        BillingSnapshot.account_id == account_id, BillingSnapshot.request_id == metering_id,
        BillingSnapshot.event_key.startswith("embedding:"), BillingSnapshot.status == "running",
    )).all()
    for snapshot in snapshots:
        reservation = (snapshot, uuid5(job_id, snapshot.event_key))
        abort_call(db, account_id, reservation, uncertain=uncertain)
