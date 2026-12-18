"""通过真实路由、身份依赖和隔离数据库验证后台只读数据口径。"""

from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from uuid import uuid4, uuid5

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select

from app import main
from app.admin import operations
from app.billing.credits import _entry, ensure_account, settle_catalog_usage
from app.billing.model_usage import finalize_request, settle_pending
from app.identity import auth
from app.infra.db import Base, Session
from app.models import (
    BillingSnapshot, CatalogModel, CreditLedgerEntry, ImageTask, LoginSession, ModelBillingSettings,
    ModelCallUsage, ModelConnection, ModelUsageRequest, ProductSuggestion, SearchToolCall, SiteAuditEvent,
    SiteModelProvider, SiteSearchSettings, SiteStorageSettings, UsageEvent, User,
)

UTC = timezone.utc
RECENT = datetime(2026, 12, 16, 11, 0, tzinfo=UTC)
SECRET = "not-for-the-admin-read-response"
PREFIX = "/site/admin"


@pytest.fixture
def app_and_db(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{(tmp_path / 'operations.db').as_posix()}")
    Base.metadata.create_all(engine)

    def isolated_db():
        with Session(engine) as connection:
            yield connection

    def block_upstream(*_args, **_kwargs):
        pytest.fail("后台读接口不应发送上游 HTTP 请求")

    main.app.dependency_overrides[main.get_db] = isolated_db
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", block_upstream)
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", block_upstream)
    try:
        with Session(engine, expire_on_commit=False) as db:
            administrator = User(email="admin@example.test", name="管理员", is_site_admin=True)
            account = User(email="user@example.test", name="用户")
            db.add_all((administrator, account))
            db.flush()
            # 不触发生命周期的全局数据库/消息队列；走与产品一致的 ASGI 路由和鉴权。
            with ExitStack() as stack:
                admin, regular, anonymous = [TestClient(main.app, headers={"X-RAG-Request": "1"}) for _ in range(3)]
                for client in (admin, regular, anonymous):
                    stack.callback(client.close)
                sign_in(db, admin, administrator)
                sign_in(db, regular, account)
                db.commit()
                yield admin, regular, anonymous, db, account, administrator
    finally:
        main.app.dependency_overrides.pop(main.get_db, None)
        engine.dispose()


def sign_in(db, client, user):
    token = str(uuid4())
    db.add(LoginSession(user_id=user.id, token_hash=auth.digest(token), csrf_token=SECRET,
                        expires_at=auth.now() + timedelta(hours=1)))
    client.cookies.set(auth.COOKIE, token)


def http_json(client, path, **params):
    response = client.get(PREFIX + path, params=params)
    assert response.status_code == 200, response.text
    assert SECRET not in response.text
    return response.json()


def make_model(db, name="示例标准模型", caps=("embedding",)):
    model = CatalogModel(name=name, capabilities=list(caps))
    db.add(model)
    db.flush()
    return model


def make_line(db, model):
    conn = ModelConnection(name="示例供应商", base_url="https://provider.example.test/v1?" + SECRET,
                           encrypted_api_key=SECRET, api_protocol="openai_embeddings")
    db.add(conn)
    db.flush()
    line = SiteModelProvider(model_id=model.id, connection_id=conn.id, key="history", name="示例线路",
                             model="upstream", enabled=False)
    db.add(line)
    db.flush()
    return line, conn


def priced_usage(db, owner, model, *, credits="2.375", cost="0.125", when=RECENT,
                 capability="embedding", mapping=None, request=None):
    request = request or uuid4()
    unit = {"image_generation": "spec", "rerank": "requests"}.get(capability, "tokens")
    key = f"image:{request}:usage" if unit == "spec" else f"usage:{request}:{capability}"
    frozen = {"model_id": str(model.id), "version": model.version, "unit": unit,
              "unit_size": 1, "credits_per_unit": credits, "cost_credits_per_unit": cost,
              "authentication": SECRET}
    if mapping:
        frozen.update(mapping_id=str(mapping.id), connection_id=str(mapping.connection_id))
    if unit == "spec":
        frozen["spec_key"] = "1024x1024:medium"
    event = settle_catalog_usage(db, owner.id, owner.id, request, capability, 1,
                                 {"prices": {capability: frozen}}, key, {"prompt": SECRET}, hold=0)
    event.created_at = when
    return event


def chat_usage(db, owner, models, *, request=None):
    """使用实际聊天结算写入多轮、多模型、缓存和工具共享的单笔账本。"""
    request = request or uuid4()
    db.add(ModelUsageRequest(request_id=request, account_id=owner.id, actor_user_id=owner.id,
                             billing_context={"source_mode": "shared", "multiplier_percent": 100},
                             formula_version="model_tools_decimal_v1", created_at=RECENT))
    db.flush()
    for number, model in enumerate(models):
        prices = {capability: {"model_id": str(model.id), "version": 1, "unit": "tokens", "unit_size": 1,
                               "credits_per_unit": rate, "cost_credits_per_unit": cost}
                  for capability, rate, cost in (
                      ("llm_input_tokens", "1.25", "0.25"), ("llm_cached_input_tokens", "0", "0"),
                      ("llm_output_tokens", "0.75", None),
                  )}
        db.add(ModelCallUsage(request_id=request, round=number, model=SECRET, status="completed", prices=prices,
                              usage={"input_tokens": 1, "cached_input_tokens": 0, "completion_tokens": 1}))
    db.add(SearchToolCall(request_id=request, call_key="search:0", capability="web_search", status="completed", units=1,
                          price={"version": 1, "unit": "calls", "unit_size": 1, "credits_per_unit": "1"},
                          encrypted_result=SECRET))
    db.flush()
    finalize_request(db, request, "completed")
    events = db.scalars(select(UsageEvent).where(UsageEvent.request_id == request)).all()
    for event in events:
        event.created_at = RECENT
    return request, events


def unsafe_event(db, owner, model, *, credit="3", metadata=None, frozen=None, when=RECENT, request=None):
    request = request or uuid4()
    event = UsageEvent(account_id=owner.id, actor_user_id=owner.id, request_id=request,
                       capability="embedding", units=1, credits=Decimal(credit), policy_version=1,
                       policy_snapshot={"model_id": str(model.id), "unit": "tokens", "cost_credits": "0.5",
                                        "formula_version": "catalog_usage_v1", **(frozen or {})},
                       idempotency_key=f"usage:{request}:embedding", metadata_json=metadata or {}, created_at=when)
    db.add(event)
    db.flush()
    return event


def test_site_admin_routes_enforce_real_identity_and_preserve_existing_account_overview(app_and_db):
    admin, regular, anonymous, db, _, _ = app_and_db
    model = make_model(db)
    db.commit()
    paths = ("/operations/overview", "/model-usage", "/model-usage/events", "/consumption",
             f"/unified-models/{model.id}/usage")
    for path in paths:
        assert anonymous.get(PREFIX + path).status_code == 401
        assert regular.get(PREFIX + path).status_code == 403
        http_json(admin, path)
    overview = http_json(admin, "/operations/overview")
    assert overview["accounts"] == http_json(admin, "/overview")
    assert overview["today"]["consumed_credits"] == "0"
    assert overview["today"]["model_usage"]["covered_cost_credits"] is None
    assert regular.get("/usage").status_code == 200


def test_overview_excludes_retired_model_without_hiding_historical_usage(app_and_db):
    admin, _, _, db, owner, _ = app_and_db
    model = make_model(db)
    ensure_account(db, owner.id, initial=100)
    event = priced_usage(db, owner, model)
    db.commit()
    assert http_json(admin, "/operations/overview")["model_readiness"]["total"] == 1
    historical = http_json(admin, "/model-usage/events", model_id=str(model.id))
    ledger = http_json(admin, "/consumption", model_id=str(model.id))
    assert historical["items"][0]["id"] == str(event.id) and ledger["consumed_credits"] == "2.375"
    model.retired_at = datetime.now(UTC)
    db.commit()
    overview = http_json(admin, "/operations/overview")
    assert overview["model_readiness"] == {"total": 0, "ready": 0, "partial": 0, "blocked": 0}
    assert next(item for item in overview["todos"] if item["key"] == "blocked_models")["count"] == 0
    assert http_json(admin, "/model-usage/events", model_id=str(model.id)) == historical
    assert http_json(admin, "/consumption", model_id=str(model.id)) == ledger


def test_chat_reconciles_across_pagination_model_and_date_but_does_not_duplicate_debits(app_and_db):
    admin, _, _, db, owner, _ = app_and_db
    a, b = make_model(db, "A", ("chat",)), make_model(db, "B", ("chat",))
    account = ensure_account(db, owner.id, initial=100)
    request, events = chat_usage(db, owner, (a, b))
    debit = db.scalar(select(CreditLedgerEntry).where(CreditLedgerEntry.idempotency_key == f"model:{request}:charge"))
    debit.created_at = RECENT + timedelta(days=1)
    tool = next(row for row in events if row.capability == "web_search")
    tool.created_at = RECENT - timedelta(days=1)
    purchase_id = uuid4()
    purchase = _entry(db, account, actor_user_id=owner.id, amount=-2, kind="storage_package_purchase",
                      idempotency_key=f"storage:{owner.id}:{purchase_id}", metadata={"name": SECRET})
    purchase.created_at = debit.created_at
    _entry(db, account, actor_user_id=owner.id, amount=-3, kind="manual_debit",
           idempotency_key="adjustment", metadata={"reason": SECRET})
    db.commit()

    all_usage = http_json(admin, "/model-usage", from_date=RECENT.isoformat(), limit=1, offset=1)
    assert all_usage["total"] == 2
    assert len(all_usage["items"]) == 1
    assert all_usage["summary"] == {
        "events": 6, "model_calls": 2, "settled_events": 6, "pending_events": 0, "unknown_events": 0,
        "settled_credits": "4", "pending_credits": "0", "unknown_credits": "0", "cost_covered_events": 4,
        "settled_without_cost_events": 2, "covered_settled_credits": "2.5", "covered_cost_credits": "0.5",
        "covered_gross_margin_credits": "2",
        "usage_units": [{"capability": cap, "unit": "tokens", "spec_key": None, "units": units}
                        for cap, units in (("llm_cached_input_tokens", 0), ("llm_input_tokens", 2), ("llm_output_tokens", 2))],
    }
    details = http_json(admin, "/model-usage/events", model_id=str(a.id), limit=1, offset=0)
    assert details["total"] == 3
    assert details["items"][0]["ledger_entry_id"] == str(debit.id)
    assert details["items"][0]["settlement_status"] == "settled"
    second = http_json(admin, "/model-usage/events", model_id=str(a.id), limit=1, offset=1)
    assert second["items"][0]["id"] != details["items"][0]["id"]
    assert second["items"][0]["ledger_entry_id"] == str(debit.id)
    cut = http_json(admin, "/consumption", from_date=RECENT.isoformat(), to_date=debit.created_at.isoformat())
    assert (cut["consumed_credits"], cut["total"]) == ("0", 0)
    ledger = http_json(admin, "/consumption", from_date=debit.created_at.isoformat(), account_id=str(owner.id))
    assert (ledger["consumed_credits"], ledger["total"]) == ("7", 2)
    matched = [item for item in ledger["items"] if item["kind"] == "usage_settlement"][0]
    assert matched["model_ids"] == sorted((str(a.id), str(b.id)))
    assert matched["amount"] == "-5"
    purchase_item = [item for item in ledger["items"] if item["kind"] == "storage_package_purchase"][0]
    assert purchase_item["model_ids"] == [] and purchase_item["request_id"] == str(purchase_id)
    for model in (a, b):
        scoped = http_json(admin, "/consumption", model_id=str(model.id))
        assert (scoped["consumed_credits"], scoped["total"], len(scoped["items"])) == ("5", 1, 1)
        assert scoped["items"][0]["id"] == str(debit.id)
    exhausted = http_json(admin, "/consumption", model_id=str(a.id), limit=1, offset=1)
    assert exhausted["items"] == [] and exhausted["consumed_credits"] == "5"


def test_pending_then_settled_keeps_frozen_cost_and_archived_line(app_and_db):
    admin, _, _, db, owner, _ = app_and_db
    model = make_model(db, caps=("embedding", "image_generation"))
    line, conn = make_line(db, model)
    account = ensure_account(db, owner.id, initial=0)
    pending = priced_usage(db, owner, model, capability="image_generation", mapping=line, cost="0")
    zero = priced_usage(db, owner, model, credits="0", cost="0", mapping=line)
    unknown_cost = priced_usage(db, owner, model, credits="0", cost=None)
    db.commit()

    original = http_json(admin, "/model-usage/events", model_id=str(model.id))
    rows = {item["id"]: item for item in original["items"]}
    paid, free, missing = (rows[str(event.id)] for event in (pending, zero, unknown_cost))
    assert (paid["settlement_status"], paid["settlement_source"], paid["cost_credits"], paid["gross_margin_credits"]) == (
        "pending", "pending_request", "0", None)
    assert paid["spec_key"] == "1024x1024:medium"
    assert (free["settlement_status"], free["settlement_source"], free["cost_credits"], free["gross_margin_credits"]) == (
        "settled", "zero_charge", "0", "0")
    assert missing["cost_credits"] is None and missing["gross_margin_credits"] is None
    assert http_json(admin, "/consumption")["total"] == 0

    _entry(db, account, actor_user_id=owner.id, amount=20, kind="manual_credit", idempotency_key="isolated-fund", metadata={})
    settle_pending(db, owner.id)
    settle_pending(db, owner.id)
    line.model_id = make_model(db, "另一目录模型").id
    line.deleted_at = RECENT + timedelta(minutes=3)
    conn.deleted_at = line.deleted_at
    conn.default_multiplier = Decimal(99)
    model.prices = {"image_generation": {"credits_per_unit": "9999", "unit": "images"}}
    db.commit()
    after = http_json(admin, "/model-usage/events", model_id=str(model.id))
    paid_after = next(row for row in after["items"] if row["id"] == str(pending.id))
    assert (paid_after["settlement_status"], paid_after["settlement_source"], paid_after["credits"],
            paid_after["cost_credits"], paid_after["gross_margin_credits"]) == ("settled", "ledger", "2.375", "0", "2.375")
    assert (paid_after["mapping_id"], paid_after["connection_id"], paid_after["line_status"]) == (
        str(line.id), str(conn.id), "archived")
    assert paid_after["line_archived_at"] == line.deleted_at.isoformat()
    result = http_json(admin, "/model-usage", model_id=str(model.id))["summary"]
    assert (result["settled_events"], result["settled_without_cost_events"], result["cost_covered_events"]) == (3, 1, 2)
    assert (result["covered_settled_credits"], result["covered_cost_credits"], result["covered_gross_margin_credits"]) == (
        "2.375", "0", "2.375")
    assert http_json(admin, "/consumption", model_id=str(model.id))["total"] == 1


def test_legacy_endpoint_keeps_frozen_scope_and_does_not_treat_missing_or_corrupt_as_settled(app_and_db):
    admin, _, _, db, owner, administrator = app_and_db
    model = make_model(db)
    missing = unsafe_event(db, owner, model)
    corrupt = unsafe_event(db, owner, model, metadata={"settlement_id": SECRET})
    bad_amount = unsafe_event(db, owner, model)
    bad_owner = unsafe_event(db, owner, model)
    no_protocol = unsafe_event(db, owner, model, credit="0", frozen={"formula_version": None, "cost_credits": "NaN"})
    for event, user, amount in ((bad_amount, owner, "-4"), (bad_owner, administrator, "-3")):
        db.add(CreditLedgerEntry(account_id=user.id, amount=Decimal(amount), kind="usage_settlement", balance_after=0,
                                 idempotency_key=f"catalog:{uuid5(event.request_id, event.idempotency_key)}:charge"))
    unsafe_event(db, owner, model, frozen={"model_id": str(model.id).upper()})
    unsafe_event(db, owner, model, frozen={"model_id": None})
    wrong_model = make_model(db, "另一模型")
    unsafe_event(db, owner, wrong_model)
    db.commit()
    awaited = {str(event.id) for event in (missing, corrupt, bad_amount, bad_owner, no_protocol)}
    result = http_json(admin, f"/unified-models/{model.id}/usage")
    assert result == http_json(admin, "/model-usage/events", model_id=str(model.id))
    assert set(result) == {"items", "limit", "offset", "total"}
    assert result["total"] == 5
    assert {item["id"] for item in result["items"]} == awaited
    for item in result["items"]:
        assert set(item) >= {"credits", "id", "request_id", "capability", "units", "unit", "cost_credits",
                             "gross_margin_credits", "mapping_id", "created_at", "settlement_status"}
        assert (item["settlement_status"], item["settlement_source"], item["gross_margin_credits"]) == (
            "unknown", "unknown", None)
    assert admin.get(PREFIX + f"/unified-models/{uuid4()}/usage").status_code == 404
    assert admin.get(PREFIX + "/unified-models/invalid/usage").status_code == 422
    assert http_json(admin, "/consumption")["total"] == 2
    assert http_json(admin, "/consumption", model_id=str(model.id))["total"] == 0


def test_inconsistent_chat_formula_groups_cannot_claim_same_debit(app_and_db):
    admin, _, _, db, owner, _ = app_and_db
    model = make_model(db, caps=("chat",))
    account = ensure_account(db, owner.id, initial=100)
    request = uuid4()
    for round_number, formula in enumerate(("model_decimal_v1", "model_tools_decimal_v1")):
        db.add(UsageEvent(account_id=owner.id, request_id=request, capability="llm_input_tokens", units=1,
                          credits=5, policy_version=1, policy_snapshot={"model_id": str(model.id),
                              "formula_version": formula, "unit": "tokens", "cost_credits": "0"},
                          idempotency_key=f"usage:{request}:model:{round_number}:llm_input_tokens"))
    _entry(db, account, actor_user_id=owner.id, amount=-5, kind="usage_settlement",
           idempotency_key=f"model:{request}:charge", metadata={"capability": "model_tokens"})
    db.commit()
    result = http_json(admin, "/model-usage")["summary"]
    assert (result["settled_credits"], result["unknown_credits"], result["unknown_events"]) == ("0", "10", 2)
    assert result["covered_gross_margin_credits"] is None
    assert http_json(admin, "/consumption")["consumed_credits"] == "5"
    assert http_json(admin, "/consumption", model_id=str(model.id))["total"] == 0


@pytest.mark.parametrize("params", [
    {"from_date": "2026-12-16T00:00:00"}, {"from_date": RECENT.isoformat(), "to_date": RECENT.isoformat()},
    {"from_date": RECENT.isoformat(), "to_date": "2026-12-16T10:59:59Z"}, {"limit": 0}, {"limit": 201},
    {"offset": -1}, {"model_id": "invalid"},
])
def test_admin_filter_validation(app_and_db, params):
    admin, *_ = app_and_db
    for path in ("/model-usage", "/model-usage/events", "/consumption"):
        assert admin.get(PREFIX + path, params=params).status_code == 422


def test_overview_today_uses_observed_activity_gaps_and_configuration_without_revealing_diagnostics(app_and_db, monkeypatch):
    admin, _, _, db, owner, administrator = app_and_db

    class FixedClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return (RECENT + timedelta(hours=1)).astimezone(tz)

    monkeypatch.setattr(operations, "datetime", FixedClock)
    model, no_line = make_model(db), make_model(db, "未完成模型")
    line, _ = make_line(db, model)
    ensure_account(db, owner.id, initial=0)
    priced_usage(db, owner, model)
    priced_usage(db, owner, model, when=RECENT - timedelta(days=1))
    for status in ("usage_missing", "outcome_unknown", "rejected"):
        db.add(BillingSnapshot(account_id=owner.id, request_id=uuid4(), event_key="embedding:0", status=status,
                               context={"model_id": str(model.id), "payload": SECRET}, created_at=RECENT))
    db.add(BillingSnapshot(account_id=owner.id, request_id=uuid4(), event_key="embedding:0", status="usage_missing",
                           context={"model_id": str(no_line.id)}, created_at=RECENT - timedelta(days=1)))
    for state in ("pending", "processing", "resolved"):
        db.add(ProductSuggestion(user_id=owner.id, account_id=owner.id, request_id=uuid4(),
                                 category="other", status=state, content=SECRET))
    db.add(ImageTask(account_id=owner.id, actor_user_id=owner.id, model_id=line.id, held_credits=0,
                     session_hash=SECRET, idempotency_key=str(uuid4()), content_hash="digest", status="uncertain",
                     payload={"prompt": SECRET}, snapshot={}, encrypted_credentials=SECRET))
    db.add(SiteSearchSettings(id=1, enabled=True, encrypted_api_key=SECRET, prices={}))
    db.add(ModelBillingSettings(id=1, enabled=True))
    db.add(SiteStorageSettings(id=1, active=True, provider="cos", bucket=SECRET, region="somewhere",
                               encrypted_secret_id=SECRET, encrypted_secret_key=SECRET))
    for user in (owner, administrator):
        db.add(SiteAuditEvent(actor_user_id=user.id, action="auth.login", target_type="user", created_at=RECENT))
    for i in range(12):
        db.add(SiteAuditEvent(action="site.settings_updated", target_type="site_settings", target_id="1",
                              created_at=RECENT - timedelta(minutes=i), details={"arbitrary": SECRET}, ip_address=SECRET))
    db.add(SiteAuditEvent(action="search.updated", result="failed", target_type="search_settings", created_at=RECENT))
    db.add(SiteAuditEvent(action="search.tested", result="success", target_type="search_settings", created_at=RECENT))
    db.commit()
    sizes = {table: db.scalar(select(func.count()).select_from(table))
             for table in (UsageEvent, CreditLedgerEntry, ModelUsageRequest, SiteAuditEvent)}
    result = http_json(admin, "/operations/overview")
    today = result["today"]
    assert today["from_date"] == "2026-12-16T00:00:00+00:00" and today["timezone"] == "UTC"
    assert (today["active_accounts"], today["metered_active_accounts"], today["model_calls"], today["consumed_credits"]) == (
        2, 1, 1, "0")
    assert today["model_usage"]["pending_credits"] == "2.375"
    assert today["model_usage"]["covered_gross_margin_credits"] is None
    assert today["measurement_gaps"] == {"usage_missing": 1, "outcome_unknown": 1}
    assert result["model_readiness"] == {"total": 2, "blocked": 2, "partial": 0, "ready": 0}
    assert {item["key"]: item["count"] for item in result["todos"]} == {
        "pending_feedback": 1, "image_review": 1, "pending_settlements": 2, "blocked_models": 2,
    }
    assert all(row["runtime_status"] == "unknown" for row in result["services"])
    services = {row["key"]: row["configuration_status"] for row in result["services"]}
    assert services["web_search"] == "incomplete" and services["model_serving"] == "incomplete"
    assert services["storage"] == "incomplete"
    assert len(result["recent_changes"]) == 10
    assert all(item["action"] == "site.settings_updated" for item in result["recent_changes"])
    filtered = http_json(admin, "/model-usage", model_id=str(model.id), from_date="2026-12-16T19:00:00+08:00")
    assert filtered["measurement_gaps"] == {"usage_missing": 1, "outcome_unknown": 1}
    assert filtered["summary"]["events"] == 1
    assert all(db.scalar(select(func.count()).select_from(table)) == size for table, size in sizes.items())
