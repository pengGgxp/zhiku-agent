"""按会话冻结费率核对累计用量、预留和首次停机原因。"""
import math
from datetime import timedelta
from decimal import Decimal, ROUND_FLOOR
from enum import Enum
from uuid import uuid5
from sqlalchemy import update
from app.identity.auth import aware
from app.billing.amounts import amount
from app.billing.credits import charge_cloud_interval, authorization_hold, ensure_account, release_hold
from app.models import CloudComputerSession as Computer


class ReconcileResult(Enum):
    CONTINUE = "continue"
    INSUFFICIENT_BALANCE = "insufficient_balance"
    RESERVATION_EXPIRED = "reservation_expired"
    STOPPED = "stopped"


def set_stop_reason(db, row, reason):
    # A manual end and maintenance can race; preserve the first persisted cause.
    db.execute(update(Computer).where(Computer.id == row.id, Computer.stop_reason.is_(None))
        .values(stop_reason=reason).execution_options(synchronize_session=False))
    db.refresh(row, ["stop_reason"])


def renewal_reserve(row):
    return amount(Decimal(str(row.snapshot["credits_per_minute"])) * row.snapshot["idle_seconds"] / 60)


def charge_at(row, end):
    if not row.started_at:
        return 0, Decimal(0)
    end = min(aware(end), aware(row.started_at) + timedelta(seconds=row.snapshot["max_seconds"]))
    if row.billing_stopped_at:
        end = min(end, aware(row.billing_stopped_at))
    seconds = max(0, math.floor((end - aware(row.started_at)).total_seconds()))
    rate = Decimal(str(row.snapshot["credits_per_minute"]))
    return seconds, amount(rate * seconds / 60)


def reconcile(db, row, end, final=False) -> ReconcileResult:
    """Round cumulative usage once; intervals book only the cumulative delta."""
    result = ReconcileResult.STOPPED if final or row.billing_stopped_at else ReconcileResult.CONTINUE
    seconds, total = charge_at(row, end)
    limit = row.charged_credits + row.held_credits
    if total > limit:
        rate = Decimal(str(row.snapshot["credits_per_minute"]))
        seconds = int((limit * 60 / rate).to_integral_value(rounding=ROUND_FLOOR)) if rate else seconds
        if not row.billing_stopped_at:
            result = ReconcileResult.RESERVATION_EXPIRED
            set_stop_reason(db, row, "reservation_expired")
        row.billing_stopped_at = aware(row.started_at) + timedelta(seconds=seconds)
        total = amount(rate * seconds / 60)
    delta = max(Decimal(0), total - row.charged_credits)
    if row.held_credits:
        release_hold(db, row.account_id, row.user_id, uuid5(row.id, f"hold:{row.billing_sequence}"), row.held_credits)
    row.held_credits = Decimal(0)
    if delta:
        charge_cloud_interval(db, account_id=row.account_id, actor_id=row.user_id, computer_id=row.id,
                              sequence=row.billing_sequence, seconds=seconds - row.billed_seconds,
                              delta=delta, snapshot=row.snapshot)
    row.charged_credits, row.billed_seconds = total, seconds
    row.billing_sequence += 1
    if not final and not row.billing_stopped_at:
        reserve = renewal_reserve(row)
        account = ensure_account(db, row.account_id)
        if account.balance < reserve:
            row.billing_stopped_at = end
            set_stop_reason(db, row, "insufficient_balance")
            return ReconcileResult.INSUFFICIENT_BALANCE
        if reserve:
            authorization_hold(db, row.account_id, row.user_id, uuid5(row.id, f"hold:{row.billing_sequence}"), reserve)
        row.held_credits = reserve
    return result
