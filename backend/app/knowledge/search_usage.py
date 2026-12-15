"""知识库管理模型的价格快照和实测用量结算。"""

from decimal import Decimal
from uuid import uuid5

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
