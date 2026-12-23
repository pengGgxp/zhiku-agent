from uuid import UUID, uuid4
from decimal import Decimal

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.billing import credits
from app.billing.credits import (
    CreditError, authorization_hold, release, reserve, settle_model_usage,
)
from app.models import CreditLedgerEntry, UsageEvent, User, UserCreditAccount
from test_auth import accounts, register


@pytest.mark.parametrize("mode", ["chat", "hold", "ocr", "embedding", "release_before_settle", "settle_before_release"])
def test_competing_credit_operations_recheck_after_lock(accounts, monkeypatch, mode):
    (owner, _, _), db = accounts
    user = UUID(register(owner)["user"]["id"])
    request = uuid4()
    (reserve if mode == "chat" else authorization_hold)(db, user, user, request, 5)
    db.commit()

    def apply(session):
        if (mode in ("chat", "hold") or (mode == "release_before_settle" and session is not db)
                or (mode == "settle_before_release" and session is db)):
            return (release if mode == "chat" else credits.release_hold)(session, user, user, request, 5)
        capability = "ocr_pages" if mode == "ocr" else "embedding_tokens"
        context = {"prices": {capability: {"unit_size": 1, "credits_per_unit": 2, "version": 1}},
                   "source_mode": "shared", "multiplier_percent": 100, "multiplier_version": 1}
        return credits.settle_usage(session, user, user, request, capability, 2, pricing_context=context)

    # 模拟另一事务在当前事务取得账号锁之前提交，固定两个会话的执行顺序。
    lock = credits.ensure_account
    first = []

    def interleave(session, *args, **kwargs):
        if session is db and not first:
            with Session(db.get_bind(), autoflush=False) as other:
                first.append(apply(other).id)
                other.commit()
        return lock(session, *args, **kwargs)

    monkeypatch.setattr(credits, "ensure_account", interleave)
    result = apply(db)
    if mode in ("chat", "hold", "ocr", "embedding"):
        assert result.id == first[0]
    db.commit()
    spent = 0 if mode in ("chat", "hold") else 4
    with Session(db.get_bind()) as observer:
        account = observer.get(UserCreditAccount, user)
        assert (account.balance, account.lifetime_granted, account.lifetime_spent) == (1000 - spent, 1000, spent)
        assert sum(observer.scalars(select(CreditLedgerEntry.amount))) == account.balance
        assert list(observer.scalars(select(UsageEvent.credits))) == ([spent] if spent else [])


def test_second_hold_rechecks_available_balance(accounts):
    (owner, _, _), db = accounts
    user = UUID(register(owner)["user"]["id"])
    stale = db.get(UserCreditAccount, user)
    assert stale.balance == 1000
    with Session(db.get_bind()) as other:
        authorization_hold(other, user, user, uuid4(), 800)
        other.commit()
    with pytest.raises(CreditError):
        authorization_hold(db, user, user, uuid4(), 300)
    db.rollback()
    assert stale.balance == 200


@pytest.mark.parametrize("mode", ["cloud", "image"])
def test_replay_after_committed_charge(accounts, mode):
    (owner, _, _), db = accounts
    user = UUID(register(owner)["user"]["id"])
    request, model = uuid4(), uuid4()
    if mode == "image":
        authorization_hold(db, user, user, request, 5)
    db.commit()
    for _ in range(2):
        with Session(db.get_bind(), autoflush=False) as session:
            if mode == "cloud":
                credits.charge_cloud_interval(session, account_id=user, actor_id=user, computer_id=request,
                    sequence=1, seconds=60, delta=Decimal(4), snapshot={"version": 1})
            else:
                assert credits.settle_legacy_images(session, account_id=user, actor_id=user, task_id=request,
                    model_id=model, operation="generate", count=2, snapshot={"rate": "2", "model_version": 1}, held=5) == 4
            session.commit()
    assert db.get(UserCreditAccount, user, populate_existing=True).balance == 996
    assert list(db.scalars(select(UsageEvent.credits))) == [4]
    assert list(db.scalars(select(CreditLedgerEntry.amount).where(CreditLedgerEntry.kind == "usage_settlement"))) == [-4]

def test_workspace_admin_cannot_mint_credits(accounts):
    (owner, _, _), db = accounts
    register(owner)

    usage = owner.get("/usage")
    assert usage.status_code == 200, usage.text
    assert usage.json()["balance"] == 1000

    payload = {
        "amount": 250,
        "note": "测试充值",
        "idempotency_key": "test-grant-001",
    }
    first = owner.post("/usage/credits", json=payload)
    second = owner.post("/usage/credits", json=payload)
    assert first.status_code == 403, first.text
    assert second.status_code == 403, second.text
    assert owner.get("/usage").json()["balance"] == 1000
    assert db.scalar(select(CreditLedgerEntry).where(
        CreditLedgerEntry.kind == "admin_grant",
    )) is None


def test_credit_reservation_is_released_idempotently_and_cannot_overdraw(accounts):
    (owner, _, _), db = accounts
    session = register(owner)
    user_id = UUID(session["user"]["id"])
    workspace_id = user_id

    request_id = uuid4()
    entry = reserve(db, workspace_id, user_id, request_id, amount=1000)
    db.commit()
    assert entry.amount == -1000
    account = db.get(UserCreditAccount, user_id)
    assert account.balance == 0
    with pytest.raises(CreditError):
        reserve(db, workspace_id, user_id, uuid4(), amount=1)
    db.rollback()

    account = db.get(UserCreditAccount, user_id)
    released = release(db, workspace_id, user_id, request_id, amount=1000)
    duplicate = release(db, workspace_id, user_id, request_id, amount=1000)
    db.commit()
    assert released.id == duplicate.id
    assert db.get(UserCreditAccount, user_id).balance == 1000


def test_model_usage_is_metered_by_configured_policy_and_hold_is_released(accounts):
    (owner, _, _), db = accounts
    session = register(owner)
    user_id = UUID(session["user"]["id"])
    workspace_id = user_id
    request_id = uuid4()
    authorization_hold(db, workspace_id, user_id, request_id, amount=1)
    from app.models import UsagePolicy
    db.add_all([UsagePolicy(account_id=workspace_id, capability=key, unit="tokens", unit_size=1000, credits_per_unit=rate)
        for key, rate in (("llm_input_tokens", 1), ("llm_output_tokens", 3))])
    db.flush()
    settle_model_usage(db, workspace_id, user_id, request_id, [{
        "prompt_tokens": 1500,
        "completion_tokens": 600,
        "source": "provider",
    }], hold=1)
    db.commit()

    account = db.get(UserCreditAccount, user_id)
    assert account.balance == Decimal("996.7000")
    events = db.scalars(select(UsageEvent).where(UsageEvent.request_id == request_id)).all()
    assert {(event.capability, event.units, event.credits) for event in events} == {
        ("llm_input_tokens", 1500, Decimal("1.5")),
        ("llm_output_tokens", 600, Decimal("1.8")),
    }
    assert all(event.policy_snapshot["unit_size"] == 1000 for event in events)

    # Replaying settlement is idempotent and cannot charge the workspace twice.
    authorization_hold(db, workspace_id, user_id, request_id, amount=1)
    settle_model_usage(db, workspace_id, user_id, request_id, [{
        "prompt_tokens": 1500,
        "completion_tokens": 600,
        "source": "provider",
    }], hold=1)
    db.commit()
    assert db.get(UserCreditAccount, user_id).balance == Decimal("996.7000")


def test_workspace_policy_routes_are_removed(accounts):
    (owner, _, _), db = accounts
    session = register(owner)
    assert owner.get("/usage/policies").status_code == 404
    db.get(User, UUID(session["user"]["id"])).is_site_admin = True
    db.commit()
    assert owner.get("/usage/policies").status_code == 404
    updated = owner.put("/usage/policies/embedding_tokens", json={
        "capability": "embedding_tokens",
        "unit": "tokens",
        "unit_size": 500,
        "credits_per_unit": 4,
        "enabled": True,
    })
    assert updated.status_code == 404
    usage = owner.get("/usage").json()
    assert "credits_per_unit" not in usage
