from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import String, case, cast, func, select
from sqlalchemy.orm import Session

from app.identity.auth import Access, get_access
from app.infra.config import get_settings
from app.model_catalog.audio import AUDIO, METERS
from app.models import (
    CreditLedgerEntry,
    UsageEvent,
    UsagePolicy,
    UserCreditAccount,
    User,
)
from app.billing.amounts import amount as credit_amount, exact_charge

CREDIT_RESERVATION = 1


def authorization_hold_amount() -> int:
    return get_settings().usage_authorization_hold_credits
DEFAULT_USAGE_POLICIES = (
    {"capability": "llm_input_tokens", "unit": "tokens", "unit_size": 1000, "credits_per_unit": 1},
    {"capability": "llm_output_tokens", "unit": "tokens", "unit_size": 1000, "credits_per_unit": 3},
    {"capability": "embedding_tokens", "unit": "tokens", "unit_size": 1000, "credits_per_unit": 1},
    {"capability": "ocr_pages", "unit": "pages", "unit_size": 1, "credits_per_unit": 10},
)


class CreditError(HTTPException):
    def __init__(self):
        super().__init__(status_code=402, detail="积分余额不足，请前往账号的积分与充值页面充值")


def ensure_policies(
    db: Session, account_id: UUID, provider_id: UUID | None = None,
) -> list[UsagePolicy]:
    existing = {
        policy.capability: policy
        for policy in db.scalars(select(UsagePolicy).where(
            UsagePolicy.account_id == account_id,
            UsagePolicy.provider_id == provider_id,
        )).all()
    }
    return list(existing.values())


def require_policy(db, account_id, capability):
    from app.billing.workspace import resolve_prices
    return resolve_prices(db, account_id, (capability,))[capability]


def ensure_account(db: Session, user_id: UUID, *, initial: int | None = None) -> UserCreditAccount:
    account = db.get(UserCreditAccount, user_id, with_for_update=True, populate_existing=True)
    if account is not None:
        return account
    if db.get(User, user_id, with_for_update=True) is None:
        raise HTTPException(404, "账号不存在")
    account = db.get(UserCreditAccount, user_id, with_for_update=True, populate_existing=True)
    if account is not None:
        return account
    from app.site.settings import signup_grant
    grant, settings_version = signup_grant(db)
    initial = grant if initial is None else initial
    account = UserCreditAccount(
        user_id=user_id,
        balance=initial,
        lifetime_granted=initial,
        lifetime_spent=0,
    )
    db.add(account)
    db.flush()
    if initial:
        db.add(CreditLedgerEntry(
            account_id=user_id,
            actor_user_id=None,
            amount=initial,
            balance_after=initial,
            kind="initial_grant",
            idempotency_key=f"user:{user_id}:initial",
            metadata_json={"reason": "account_created", "site_settings_version": settings_version},
        ))
    return account


def _entry(
    db: Session,
    account: UserCreditAccount,
    *,
    actor_user_id: UUID | None,
    amount: Decimal | int,
    kind: str,
    idempotency_key: str,
    metadata: dict,
) -> CreditLedgerEntry:
    existing = db.scalar(select(CreditLedgerEntry).where(
        CreditLedgerEntry.idempotency_key == idempotency_key,
    ))
    if existing is not None:
        return existing
    amount = credit_amount(amount)
    if amount < 0 and account.balance < -amount:
        raise CreditError()
    account.balance += amount
    if amount > 0:
        account.lifetime_granted += amount
    else:
        account.lifetime_spent += -amount
    entry = CreditLedgerEntry(
        account_id=account.user_id,
        actor_user_id=actor_user_id,
        amount=amount,
        balance_after=account.balance,
        kind=kind,
        idempotency_key=idempotency_key,
        metadata_json=metadata,
    )
    db.add(entry)
    db.flush()
    return entry


def charge_storage_package(db, account, *, actor_id, request_id, entitlement_id, name, package_id, price):
    """在权益创建事务内按购买请求记账，零价购买也保留流水。"""
    return _entry(db, account, actor_user_id=actor_id, amount=-price, kind="storage_package_purchase",
                  idempotency_key=f"storage:{actor_id}:{request_id}",
                  metadata={"entitlement_id": str(entitlement_id), "name": name, "package_id": package_id})


def _existing_usage(db, key, account_id, request_id, capability, units):
    """取得账号锁后核对用量回执，避免等待锁期间另一事务已完成结算。"""
    existing = db.scalar(select(UsageEvent).where(UsageEvent.idempotency_key == key))
    if existing is not None and (existing.account_id, existing.request_id, existing.capability, existing.units) != (
            account_id, request_id, capability, units):
        raise HTTPException(409, "计费授权已使用")
    return existing


def charge_cloud_interval(db, *, account_id, actor_id, computer_id, sequence, seconds, delta, snapshot):
    """按云电脑结算序号写入扣款与用量；生命周期由云电脑模块推进。"""
    account = ensure_account(db, account_id)
    key = f"cloud:{computer_id}:usage:{sequence}"
    existing = _existing_usage(db, key, account_id, computer_id, "cloud_computer", max(0, seconds))
    if existing is not None:
        if existing.credits != credit_amount(delta):
            raise HTTPException(409, "计费授权已使用")
        return
    _entry(db, account, actor_user_id=actor_id, amount=-delta,
           kind="usage_settlement", idempotency_key=f"cloud:{computer_id}:charge:{sequence}",
           metadata={"capability": "cloud_computer", "computer_id": str(computer_id), "seconds": seconds})
    db.add(UsageEvent(account_id=account_id, actor_user_id=actor_id, request_id=computer_id,
                      capability="cloud_computer", units=max(0, seconds), credits=delta,
                      policy_version=snapshot["version"],
                      policy_snapshot={k: v for k, v in snapshot.items() if k != "blocked_hosts"},
                      idempotency_key=key,
                      metadata_json={"computer_id": str(computer_id)}))
    db.flush()


def settle_legacy_images(db, *, account_id, actor_id, task_id, model_id, operation, count, snapshot, held):
    """沿用迁移前图片任务的冻结报价、扣款键和事件口径，不提交事务。"""
    account = ensure_account(db, account_id)
    credits = credit_amount(Decimal(snapshot["rate"]) * count)
    capability = "image_generation" if operation == "generate" else "image_edit"
    key = f"image:{task_id}:usage"
    existing = _existing_usage(db, key, account_id, task_id, capability, count)
    if existing is not None:
        if existing.credits != credits or existing.metadata_json.get("model_id") != str(model_id):
            raise HTTPException(409, "计费授权已使用")
        return existing.credits
    release_hold(db, account_id, actor_id, task_id, held)
    if credits:
        _entry(db, account, actor_user_id=actor_id, amount=-credits, kind="usage_settlement",
               idempotency_key=f"image:{task_id}:charge",
               metadata={"capability": "image_generation", "task_id": str(task_id), "images": count})
    db.add(UsageEvent(account_id=account_id, actor_user_id=actor_id, request_id=task_id,
                      capability=capability, units=count,
                      credits=credits, policy_version=snapshot["model_version"], policy_snapshot=snapshot,
                      idempotency_key=key,
                      metadata_json={"task_id": str(task_id), "model_id": str(model_id)}))
    db.flush()
    return credits


def adjust_balance(db, account_id, actor_user_id, request_id, amount, reason, expected_balance):
    """Serialize manual adjustments with all existing debit and recharge paths."""
    account = ensure_account(db, account_id, initial=0)
    key = f"admin-credit:{account_id}:{request_id}"
    existing = db.scalar(select(CreditLedgerEntry).where(CreditLedgerEntry.idempotency_key == key))
    if existing:
        if (existing.actor_user_id != actor_user_id or existing.amount != amount
                or existing.metadata_json.get("reason") != reason):
            raise HTTPException(409, "这次调整的内容已变更，请重新发起调整")
        return account, existing, False
    if account.balance != expected_balance:
        raise HTTPException(409, "积分余额已变化，请刷新余额后重新确认")
    if account.balance + amount < 0:
        raise HTTPException(422, "扣减积分不能超过当前余额")
    maximum = 2_147_483_647
    if (account.balance + amount > maximum
            or (amount > 0 and account.lifetime_granted + amount > maximum)
            or (amount < 0 and account.lifetime_spent - amount > maximum)):
        raise HTTPException(422, "调整后积分超出支持范围，请减小数量")
    entry = _entry(db, account, actor_user_id=actor_user_id, amount=amount,
        kind="manual_credit" if amount > 0 else "manual_debit", idempotency_key=key,
        metadata={"reason": reason})
    return account, entry, True


def reserve(
    db: Session,
    account_id: UUID,
    actor_user_id: UUID,
    request_id: UUID,
    amount: int = CREDIT_RESERVATION,
) -> CreditLedgerEntry:
    account = ensure_account(db, account_id)
    return _entry(
        db,
        account,
        actor_user_id=actor_user_id,
        amount=-amount,
        kind="chat_reservation",
        idempotency_key=f"chat:{request_id}:reserve",
        metadata={"request_id": str(request_id), "credits": amount},
    )


def release(
    db: Session,
    account_id: UUID,
    actor_user_id: UUID | None,
    request_id: UUID,
    amount: int = CREDIT_RESERVATION,
) -> CreditLedgerEntry:
    account = ensure_account(db, account_id, initial=0)
    existing = db.scalar(select(CreditLedgerEntry).where(
        CreditLedgerEntry.idempotency_key == f"chat:{request_id}:release",
    ))
    if existing is not None:
        return existing
    entry = _entry(
        db,
        account,
        actor_user_id=actor_user_id,
        amount=amount,
        kind="chat_release",
        idempotency_key=f"chat:{request_id}:release",
        metadata={"request_id": str(request_id), "credits": amount},
    )
    if entry.kind == "chat_release":
        account.lifetime_granted -= amount
        account.lifetime_spent -= amount
        db.flush()
    return entry


def release_hold(
    db: Session,
    account_id: UUID,
    actor_user_id: UUID | None,
    request_id: UUID,
    amount: int = CREDIT_RESERVATION,
) -> CreditLedgerEntry:
    account = ensure_account(db, account_id, initial=0)
    existing = db.scalar(select(CreditLedgerEntry).where(
        CreditLedgerEntry.idempotency_key == f"usage:{request_id}:release",
    ))
    if existing is not None:
        return existing
    entry = _entry(
        db, account, actor_user_id=actor_user_id, amount=amount,
        kind="usage_hold_release",
        idempotency_key=f"usage:{request_id}:release",
        metadata={"request_id": str(request_id), "internal": True},
    )
    account.lifetime_granted -= amount
    account.lifetime_spent -= amount
    db.flush()
    return entry


def authorization_hold(
    db: Session,
    account_id: UUID,
    actor_user_id: UUID,
    request_id: UUID,
    amount: int = 1,
) -> CreditLedgerEntry:
    """Reserve a small internal hold; final billing is based on measured usage."""
    return _entry(
        db, ensure_account(db, account_id), actor_user_id=actor_user_id,
        amount=-amount, kind="usage_hold",
        idempotency_key=f"usage:{request_id}:hold",
        metadata={"request_id": str(request_id), "internal": True},
    )


def release_embedding_hold(db: Session, account_id: UUID, job_id: UUID) -> None:
    hold = db.scalar(select(CreditLedgerEntry).where(
        CreditLedgerEntry.idempotency_key == f"usage:{job_id}:hold"))
    if hold is not None:
        release_hold(db, account_id, None, job_id, -hold.amount)


def settle_usage(
    db: Session,
    account_id: UUID,
    actor_user_id: UUID | None,
    request_id: UUID,
    capability: str,
    units: int,
    *,
    metadata: dict | None = None,
    event_key: str | None = None,
    provider_id: UUID | None = None,
    provider_key: str | None = None,
    pricing_context: dict | None = None,
) -> UsageEvent:
    """Record one measured event and reconcile it against the internal hold."""
    if units < 0:
        raise ValueError("usage units cannot be negative")
    idempotency_key = f"usage:{request_id}:{event_key or capability}"
    account = ensure_account(db, account_id)
    existing = _existing_usage(db, idempotency_key, account_id, request_id, capability, units)
    if existing is not None:
        return existing
    from app.billing.workspace import operation_snapshot, multiplier, finish_operation
    if pricing_context is None:
        pricing_context = operation_snapshot(db, account_id, request_id, event_key or capability,
            capabilities=(capability,), provider_id=provider_id).context
    price = pricing_context["prices"][capability]
    exact = exact_charge(units, price) * multiplier(pricing_context)
    credits = credit_amount(exact)
    hold_entry = db.scalar(select(CreditLedgerEntry).where(
        CreditLedgerEntry.idempotency_key == f"usage:{request_id}:hold"))
    if hold_entry:
        release_hold(db, account_id, actor_user_id, request_id, -hold_entry.amount)
    if credits:
        _entry(
            db, account, actor_user_id=actor_user_id, amount=-credits,
            kind="usage_settlement",
            idempotency_key=f"{idempotency_key}:charge",
            metadata={"request_id": str(request_id), "capability": capability, "units": units},
        )
    event = UsageEvent(
        account_id=account_id, actor_user_id=actor_user_id, request_id=request_id,
        provider_id=provider_id, provider_key=provider_key,
        capability=capability, units=units, credits=credits,
        policy_version=price["version"],
        policy_snapshot={
            **price, **{key: pricing_context[key] for key in (
                "source_mode", "multiplier_percent", "multiplier_version")},
            "formula_version": "usage_decimal_v1",
            "provider_id": str(provider_id) if provider_id else None,
            "provider_key": provider_key,
        },
        idempotency_key=idempotency_key,
        metadata_json=metadata or {},
    )
    db.add(event)
    finish_operation(db, account_id, request_id, event_key or capability)
    db.flush()
    return event


def settle_catalog_usage(db, account_id, actor_user_id, request_id, capability, units, snapshot,
                         idempotency_key, metadata=None, *, hold=None):
    """按冻结价格记录实际用量；余额不足时保留一笔待扣款。"""
    from uuid import uuid5

    from app.billing.catalog_prices import margin_fields
    from app.billing.workspace import multiplier
    from app.models import BillingSnapshot, ModelUsageRequest

    if type(units) is not int or not 0 <= units <= 2_147_483_647:
        raise ValueError("计费单位数量无效")
    row = snapshot if isinstance(snapshot, BillingSnapshot) else None
    if row is not None and (row.account_id != account_id or row.request_id != request_id):
        raise ValueError("计费快照与账号或请求不匹配")
    context = row.context if row is not None else snapshot
    account = ensure_account(db, account_id)
    existing = _existing_usage(db, idempotency_key, account_id, request_id, capability, units)
    if existing is not None:
        return existing
    price = context["prices"][capability]
    total = credit_amount(exact_charge(units, price) * multiplier(context))
    if hold is None:
        hold_entry = db.scalar(select(CreditLedgerEntry).where(
            CreditLedgerEntry.account_id == account_id,
            CreditLedgerEntry.idempotency_key == f"usage:{request_id}:hold"))
        hold = -hold_entry.amount if hold_entry else 0
    if hold:
        release_hold(db, account_id, actor_user_id, request_id, hold)
    debt_id = uuid5(request_id, idempotency_key)
    pending = total > account.balance
    entry_metadata = {"request_id": str(request_id), "capability": capability,
                      "model_id": price.get("model_id"), "unit": price["unit"], "units": units,
                      "usage_key": idempotency_key}
    if pending:
        db.add(ModelUsageRequest(request_id=debt_id, account_id=account_id, actor_user_id=actor_user_id,
                                 hold=0, credits=total, status="pending", formula_version="catalog_usage_v1",
                                 billing_context={"usage": entry_metadata}))
    elif total:
        _entry(db, account, actor_user_id=actor_user_id, amount=-total, kind="usage_settlement",
               idempotency_key=f"catalog:{debt_id}:charge", metadata=entry_metadata)
    event = UsageEvent(account_id=account_id, actor_user_id=actor_user_id, request_id=request_id,
                       capability=capability, units=units, credits=total, policy_version=price["version"],
                       policy_snapshot={**price, "formula_version": "catalog_usage_v1",
                           "multiplier_percent": context.get("multiplier_percent", 100),
                           "multiplier_version": context.get("multiplier_version", 0),
                           **margin_fields(price, units, total)},
                       idempotency_key=idempotency_key,
                       metadata_json={**(metadata or {}), **({"settlement_id": str(debt_id)} if pending else {})})
    db.add(event)
    if row is not None:
        row.status = "complete"
    db.flush()
    return event


def settle_model_usage(
    db: Session,
    account_id: UUID,
    actor_user_id: UUID | None,
    request_id: UUID,
    usage_events: list[dict],
    hold: int = CREDIT_RESERVATION,
    provider_id: UUID | None = None,
    provider_key: str | None = None,
) -> Decimal:
    if any(usage.get("billing_snapshot_id") for usage in usage_events):
        return settle_shared_legacy_model(db, account_id, actor_user_id, request_id, usage_events, hold)
    from app.billing.workspace import operation_snapshot, context_for_workspace
    context = context_for_workspace(db, account_id)
    event_provider_id = provider_id
    event_provider_key = provider_key
    if usage_events and event_provider_id is None:
        raw_provider_id = usage_events[0].get("provider_id")
        try:
            event_provider_id = UUID(str(raw_provider_id)) if raw_provider_id else None
        except (TypeError, ValueError):
            event_provider_id = None
        event_provider_key = usage_events[0].get("provider_key")
    prepared = []
    for index, usage in enumerate(usage_events):
        snapshot = operation_snapshot(db, account_id, request_id, f"model:{index}",
            capabilities=("llm_input_tokens", "llm_output_tokens"),
            provider_id=event_provider_id, context=context)
        prepared.append({**usage, "billing_snapshot_id": str(snapshot.id),
            "provider_id": str(event_provider_id) if event_provider_id else None,
            "provider_key": event_provider_key})
    return settle_shared_legacy_model(db, account_id, actor_user_id, request_id, prepared, hold)


def settle_shared_legacy_model(db, account_id, actor_user_id, request_id, usage_events, hold):
    from app.models import BillingSnapshot
    from app.billing.workspace import allocate, multiplier, finish_operation
    from app.billing.chat_usage import priced_parts
    account = ensure_account(db, account_id)
    charge_key = f"usage:{request_id}:legacy-model:charge"
    existing = db.scalar(select(CreditLedgerEntry).where(CreditLedgerEntry.idempotency_key == charge_key))
    events = db.scalars(select(UsageEvent).where(UsageEvent.request_id == request_id,
        UsageEvent.account_id == account_id, UsageEvent.idempotency_key.startswith(f"usage:{request_id}:model:"))).all()
    if existing or events:
        return sum(row.credits for row in events)
    parts, seen = [], set()
    for index, usage in enumerate(usage_events):
        snapshot = db.get(BillingSnapshot, UUID(usage["billing_snapshot_id"]))
        if snapshot is None or snapshot.account_id != account_id or snapshot.request_id != request_id:
            raise ValueError("billing snapshot scope mismatch")
        if snapshot.id in seen:
            continue
        seen.add(snapshot.id)
        for capability, units, price in priced_parts(usage, snapshot.context["prices"], cache_read=False):
            exact = exact_charge(units, price) * multiplier(snapshot.context)
            parts.append((index, capability, units, price, snapshot, exact))
    total, allocations = allocate([part[-1] for part in parts])
    # Return the reservation atomically before testing the full request debit.
    release_hold(db, account_id, actor_user_id, request_id, hold)
    if total and account.balance >= total:
        _entry(db, account, actor_user_id=actor_user_id, amount=-total, kind="usage_settlement",
            idempotency_key=charge_key, metadata={"request_id": str(request_id), "capability": "model_tokens"})
    elif total:
        from app.models import ModelUsageRequest
        db.add(ModelUsageRequest(request_id=request_id, account_id=account_id,
            actor_user_id=actor_user_id, status="pending", credits=total, hold=0,
            outcome="confirmed_usage", formula_version="model_decimal_v1"))
    for (index, capability, units, price, snapshot, exact), credits in zip(parts, allocations):
        from app.billing.catalog_prices import margin_fields
        usage = usage_events[index]
        db.add(UsageEvent(account_id=account_id, actor_user_id=actor_user_id, request_id=request_id,
            provider_id=UUID(usage["provider_id"]) if usage.get("provider_id") else None,
            provider_key=usage.get("provider_key"), capability=capability, units=units, credits=credits,
             policy_version=price["version"], policy_snapshot={**price, **margin_fields(price, units, credits), **{
                key: snapshot.context[key] for key in ("source_mode", "multiplier_percent", "multiplier_version")},
                "formula_version": "model_decimal_v1"},
            idempotency_key=f"usage:{request_id}:model:{index}:{capability}",
             metadata_json={"round": index, "source": usage.get("source"), "snapshot_id": str(snapshot.id),
                 "cache_status": usage.get("cache_status"), "cache_creation_status": usage.get("cache_creation_status"),
                "exact_numerator": str(exact.numerator), "exact_denominator": str(exact.denominator)}))
        snapshot.status = "complete"
    finish_operation(db, account_id, request_id)
    db.flush()
    return total


def reconcile_hold(
    db: Session,
    account_id: UUID,
    actor_user_id: UUID | None,
    request_id: UUID,
    actual_credits: Decimal | int,
    hold: int = 1,
) -> None:
    # The hold authorizes the request; it is always returned after measured
    # usage is charged. The measured settlement is the only final debit.
    release_hold(db, account_id, actor_user_id, request_id, hold)


def recharge(
    db: Session,
    account_id: UUID,
    actor_user_id: UUID,
    amount: int,
    order_id: UUID,
    amount_fen: int,
) -> CreditLedgerEntry:
    account = ensure_account(db, account_id, initial=0)
    return _entry(
        db,
        account,
        actor_user_id=actor_user_id,
        amount=amount,
        kind="paid_recharge",
        idempotency_key=f"recharge:{order_id}:paid",
        metadata={"order_id": str(order_id), "amount_fen": amount_fen},
    )


def billing_week():
    zone = timezone(timedelta(hours=8))
    today = datetime.now(zone).date()
    return {d: datetime.combine(d, datetime.min.time(), zone).astimezone(timezone.utc)
            for d in (today - timedelta(days=i) for i in reversed(range(7)))}


def billing_day(day: date, column):
    start = billing_week().get(day)
    if not start:
        raise HTTPException(422, "请重新选择近七天的日期")
    return (column >= start) & (column < start + timedelta(days=1))


def visible_entries(user_id: UUID):
    return select(CreditLedgerEntry).where(
        CreditLedgerEntry.account_id == user_id,
        CreditLedgerEntry.kind.not_in(("usage_hold", "usage_hold_release", "usage_hold_reconciliation")),
    )


def build_router(get_db):
    router = APIRouter(prefix="/usage", tags=["usage"])

    @router.get("")
    def read_usage(day: date | None = None, db: Session = Depends(get_db), access: Access = Depends(get_access)):
        from app.billing.model_usage import pending_credits
        account = ensure_account(db, access.user_id)
        db.commit()
        entries = db.scalars(visible_entries(access.user_id).order_by(
            CreditLedgerEntry.created_at.desc(), CreditLedgerEntry.id.desc()).limit(20)).all()
        measurement = case((UsageEvent.capability.in_(AUDIO),
            UsageEvent.capability + ":" + UsageEvent.policy_snapshot["unit"].as_string()), else_=UsageEvent.capability)
        usage_query = (
            select(measurement, func.sum(UsageEvent.units), func.sum(UsageEvent.credits), func.count())
            .where(UsageEvent.account_id == access.user_id)
            .where(UsageEvent.policy_snapshot["cost_only"].as_boolean().is_not(True))
            .group_by(measurement)
        )
        if day:
            usage_query = usage_query.where(billing_day(day, UsageEvent.created_at))
        usage_rows = db.execute(usage_query).all()
        return {
            "balance": account.balance,
            "lifetime_granted": account.lifetime_granted,
            "lifetime_spent": account.lifetime_spent,
            "pending_credits": pending_credits(db, access.user_id),
            "usage": {
                "events": sum(1 for item in entries if item.kind == "usage_settlement"),
                "units": {
                    capability: {"units": int(units or 0), "credits": credits or Decimal(0), "events": events}
                    for capability, units, credits, events in usage_rows
                },
            },
            "entries": [
                {
                    "id": str(item.id),
                    "amount": item.amount,
                    "balance_after": item.balance_after,
                    "kind": item.kind,
                    "metadata": {} if item.kind in ("manual_credit", "manual_debit") else item.metadata_json,
                    "created_at": item.created_at.isoformat(),
                }
                for item in entries
            ],
        }

    @router.get("/ledger")
    def ledger(day: date | None = None, direction: Literal["all", "credit", "debit"] = "all",
               page: int = Query(1, ge=1, le=1000000), capability: str | None = Query(None, max_length=80),
               db: Session = Depends(get_db), access: Access = Depends(get_access)):
        # 图表和明细统一按北京时间切日，汇总不受分页影响。
        week = billing_week()
        entry = CreditLedgerEntry
        query = visible_entries(access.user_id)
        starts = list(week.values())
        local_day = case(*[(entry.created_at >= start, index) for index, start in reversed(list(enumerate(starts)))])
        totals = dict(db.execute(query.with_only_columns(local_day.label("day"), (-func.sum(entry.amount)).label("spent")).where(
            entry.created_at >= starts[0], entry.created_at < starts[-1] + timedelta(days=1), entry.amount < 0,
        ).group_by(local_day)).all())
        if day:
            query = query.where(billing_day(day, entry.created_at))
        if capability:
            # 模型的一次扣减可能合并了输入、输出等多条用量。
            related = select(cast(UsageEvent.request_id, String)).where(
                UsageEvent.account_id == access.user_id, UsageEvent.capability == capability)
            category = entry.metadata_json["capability"].as_string()
            name, _, meter = capability.partition(":")
            query = query.where(entry.kind == "usage_settlement")
            if name in AUDIO and meter in METERS:
                query = query.where(category == name, entry.metadata_json["meters"][meter].as_integer().is_not(None))
            else:
                query = query.where((category == capability) | (
                    (category == "model_tokens") & entry.metadata_json["request_id"].as_string().in_(related)))
        if direction != "all":
            query = query.where(entry.amount < 0 if direction == "debit" else entry.amount > 0)
        total, spent = db.execute(query.with_only_columns(
            func.count(entry.id), (-func.sum(entry.amount).filter(entry.amount < 0)).label("spent")
        )).one()
        rows = db.scalars(query.order_by(entry.created_at.desc(), entry.id.desc()).offset((page - 1) * 20).limit(20))
        return {
            "days": [{"date": d, "spent": totals.get(i, 0)} for i, d in enumerate(week)],
            "total": total, "spent": spent or 0,
            "items": [{
                "id": row.id, "amount": row.amount, "balance_after": row.balance_after,
                "kind": row.kind, "created_at": row.created_at,
                "metadata": {key: row.metadata_json[key] for key in ("capability", "units", "order_id", "meters")
                             if key in row.metadata_json} if row.kind in ("usage_settlement", "paid_recharge") else {},
            } for row in rows],
        }

    @router.post("/credits")
    def add_credits(access: Access = Depends(get_access)):
        raise HTTPException(403, "不支持直接增加积分，请使用积分充值")

    return router
