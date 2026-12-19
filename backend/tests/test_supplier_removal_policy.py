"""用真实用户与计费入口验证移除映射后的权限、默认线路和历史价格。"""
from copy import deepcopy
from decimal import Decimal
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from httpx_sse import EventSource
from sqlalchemy import URL, create_engine, event, func, select

from app import main
from app.billing.catalog_prices import CHAT
from app.conversations import execution, jobs
from app.identity import auth
from app.images import tasks as image_tasks
from app.infra.db import Base, Session, sessionmaker
from app.model_runtime import client as model_client
from app.model_runtime.client import LLMUsage, ToolResponse
from app.models import (BillingSnapshot, CatalogModel, ConversationExecution, ConversationTitleTask,
                        CreditLedgerEntry, ImageModelSettings, ImageTask, LLMProviderConfig,
                        ModelBillingSettings, ModelConnection, SiteModelProvider, UsageEvent,
                        UserCreditAccount, UserModelPolicy, WorkspaceFile, WorkspaceFileVersion)
from auth_helpers import StreamingTestProvider
from test_auth import register
from test_model_connections import configure_model, connection, model as mapping_input
from test_shared_providers import prices, setup_site, standard_model


@pytest.fixture
def admin_and_members(monkeypatch, legacy_skill_accounts, tmp_path):
    # 提交请求、Worker 和断言共用数据库文件，但并发事务不能共用一个 SQLite 连接。
    engine = create_engine(URL.create("sqlite+pysqlite", database=str(tmp_path / "removal-policy.db")))

    @event.listens_for(engine, "connect")
    def enable_foreign_keys(connection, _):
        connection.execute("PRAGMA foreign_keys = ON")

    def request_session():
        with Session(engine) as session:
            yield session

    Base.metadata.create_all(engine)
    try:
        with Session(engine) as db:
            # 不触发应用 lifespan；请求和断言各自管理 Session。
            admin = TestClient(main.app, headers={"X-RAG-Request": "1"})
            try:
                monkeypatch.setitem(main.app.dependency_overrides, main.get_db, request_session)
                monkeypatch.setattr(auth, "rate_limit", lambda *_args, **_kwargs: None)
                _, _, identity = setup_site(((admin, None, None), db), monkeypatch)
                yield admin, db, UUID(identity["user"]["id"])
            finally:
                admin.close()
    finally:
        engine.dispose()


@pytest.fixture
def members():
    clients = [TestClient(main.app, headers={"X-RAG-Request": "1"}) for _ in range(2)]
    try:
        yield clients
    finally:
        for client in clients:
            client.close()


def provider(admin, db, name, rate=4, *, model_id=None):
    supplier = connection(admin)
    payload = {**mapping_input(supplier, "model-one", model_id=model_id or standard_model(db, name)), "name": name}
    path = "/site/admin/model-mappings"
    created = admin.post(path, json=payload)
    assert created.status_code == 201, created.text
    row = created.json()
    if model_id is None:
        configure_model(admin, row, rate)
    enabled = admin.put(f"{path}/{row['id']}", json={**payload, "version": row["version"], "enabled": True})
    assert enabled.status_code == 200, enabled.text
    return enabled.json()


def remove(admin, route, *, impact=None):
    path = f"/site/admin/model-mappings/{route.id}"
    version = {"version": route.version}
    response = admin.post(f"{path}/removal-preview", json=version)
    assert response.status_code == 200, response.text
    preview = response.json()
    assert not preview["blockers"] and preview["preview_token"], preview
    if impact:
        assert impact in {item["code"] for item in preview["impacts"]}
    response = admin.request("DELETE", path, json={**version, "preview_token": preview["preview_token"]})
    assert response.status_code == 204, response.text
    return preview


def chat_submit(http, conversation, model_id=None):
    body = {"request_id": str(uuid4()), "query": "验证没有静默选择模型"}
    if model_id is not None:
        body["model_id"] = str(model_id)
    return http.post(f"/conversations/{conversation}/messages", json=body)


def new_conversation(http):
    response = http.post("/conversations", json={})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def money_state(db, user_id):
    return (db.get(UserCreditAccount, user_id, populate_existing=True).balance,
            db.scalar(select(func.count()).select_from(CreditLedgerEntry).where(CreditLedgerEntry.account_id == user_id)),
            db.scalar(select(func.count()).select_from(BillingSnapshot).where(BillingSnapshot.account_id == user_id)))


def test_legacy_lists_neither_hide_published_models_nor_open_unpublished_bindings(admin_and_members, members, monkeypatch):
    admin, db, _ = admin_and_members
    removed = provider(admin, db, "退役旧映射", 3)
    paid = provider(admin, db, "公开收费模型", 7)
    private = provider(admin, db, "尚未发布的独立模型", 11)
    provider(admin, db, "同标准模型的活跃线路", model_id=removed["model_id"])
    old = db.get(SiteModelProvider, UUID(removed["id"]))
    hidden = db.get(SiteModelProvider, UUID(private["id"]))
    hidden.published = False
    db.commit()
    restricted, unaffected = members
    uid = UUID(register(restricted, "restriction@example.com")["user"]["id"])
    other = UUID(register(unaffected, "same-standard@example.com")["user"]["id"])
    db.add_all([
        UserModelPolicy(user_id=uid, available_models=[removed["id"]], default_model=removed["id"],
                        billing_multiplier_percent=175, version=3),
        UserModelPolicy(user_id=other, available_models=[], default_model=removed["model_id"],
                        billing_multiplier_percent=140, version=4),
        LLMProviderConfig(account_id=uid, site_provider_id=hidden.id, key="untouched-hidden-binding", name="旧内部关联",
                          model=hidden.model, base_url="", encrypted_api_key="", active=False),
    ])
    db.commit()
    before = money_state(db, uid)
    assert restricted.get("/models").json()["default_model_id"] == removed["model_id"]
    published = {removed["model_id"], paid["model_id"]}
    for member in members:
        assert {item["id"] for item in member.get("/models").json()["models"]} == published
    dispatched = []
    monkeypatch.setattr(jobs, "dispatch", dispatched.append)

    preview = remove(admin, old, impact="account_default")
    assert "account_allowlist" not in {item["code"] for item in preview["impacts"]}
    restricted_policy = db.get(UserModelPolicy, uid, populate_existing=True)
    assert (restricted_policy.available_models, restricted_policy.default_model) == ([removed["id"]], None)
    assert (restricted_policy.billing_multiplier_percent, restricted_policy.version) == (175, 4)
    surviving = db.get(UserModelPolicy, other, populate_existing=True)
    assert (surviving.available_models, surviving.default_model) == ([], removed["model_id"])
    assert (surviving.billing_multiplier_percent, surviving.version) == (140, 4)
    assert unaffected.get("/models").json()["default_model_id"] == removed["model_id"]
    directory = restricted.get("/models/available").json()
    assert {item["id"] for item in directory["models"]} == published and directory["default_provider_id"] is None
    conversation = new_conversation(restricted)
    response = chat_submit(restricted, conversation, private["model_id"])
    assert response.status_code == 503, response.text
    assert not dispatched and money_state(db, uid) == before
    accepted = chat_submit(restricted, conversation, paid["model_id"])
    assert accepted.status_code == 200, accepted.text
    assert len(dispatched) == 1


def test_queued_chat_never_sends_when_its_only_line_is_unpublished(admin_and_members, monkeypatch):
    admin, db, uid = admin_and_members
    chat = provider(admin, db, "队列中的公开模型", 3)
    conversation = new_conversation(admin)
    before = money_state(db, uid)[0]
    submitted = chat_submit(admin, conversation, chat["model_id"])
    assert submitted.status_code == 200, submitted.text
    request = UUID(submitted.json()["request_id"])
    db.get(SiteModelProvider, UUID(chat["id"])).published = False
    db.commit()
    monkeypatch.setattr(model_client.httpx, "post", lambda *_a, **_kw: pytest.fail("已取消发布的对话线路不得发送"))
    monkeypatch.setattr(model_client.httpx, "AsyncClient", lambda *_a, **_kw: pytest.fail("已取消发布的对话线路不得发送"))
    jobs.run(request, factory=sessionmaker(bind=db.get_bind(), expire_on_commit=False))
    db.expire_all()
    assert db.get(ConversationExecution, request).status == "failed"
    assert not db.scalar(select(UsageEvent.id).where(UsageEvent.request_id == request))
    assert money_state(db, uid)[0] == before


def test_chat_default_and_queued_title_never_switch_and_old_binding_remains_historical(admin_and_members, monkeypatch):
    admin, db, uid = admin_and_members
    retired = provider(admin, db, "低价旧默认", 2)
    paid = provider(admin, db, "昂贵备用标准模型", 13)
    old = db.get(SiteModelProvider, UUID(retired["id"]))
    db.get(ModelBillingSettings, 1).default_provider_id = old.id
    db.commit()
    seen = []

    class OldResponse(StreamingTestProvider):
        def complete_with_tools(self, messages, tools, tool_choice):
            seen.append(self.config.site_provider_id)
            self.last_usage = LLMUsage(prompt_tokens=1000, completion_tokens=1000)
            return ToolResponse("已完成的旧回答", [], self.last_usage)

    monkeypatch.setattr(execution, "OpenAICompatibleChatProvider", OldResponse)
    conversation = new_conversation(admin)
    path = f"/conversations/{conversation}"
    request = {"request_id": str(uuid4()), "model_id": retired["model_id"], "query": "hello"}
    submitted = admin.post(f"{path}/messages", json=request)
    assert submitted.status_code == 200, submitted.text
    assert submitted.json()["request_id"] == request["request_id"]
    # 运行真实 Worker，完成后通过认证的 SSE 路由读取持久化事件。
    jobs.run(request["request_id"], factory=sessionmaker(bind=db.get_bind(), expire_on_commit=False))
    response = admin.get(f"{path}/requests/{request['request_id']}/events")
    assert response.status_code == 200, response.text
    events = list(EventSource(response).iter_sse())
    assert events[-1].json()["status"] == "completed" and seen == [retired["id"]]
    original = UUID(request["request_id"])
    history = db.scalars(select(UsageEvent).where(UsageEvent.request_id == original)).all()
    billed = {entry.id: (entry.credits, deepcopy(entry.policy_snapshot)) for entry in history}
    assert billed and sum(credits for credits, _ in billed.values()) == 4
    binding_id = history[0].provider_id
    binding = db.get(LLMProviderConfig, binding_id)
    binding.active = True
    old.published = False
    db.commit()
    assert db.get(ModelBillingSettings, 1).default_provider_id == old.id
    assert admin.get("/models/available").json()["default_model_id"] is None
    title = db.get(ConversationTitleTask, UUID(conversation), populate_existing=True)
    assert title is not None and title.status == "queued"
    before = money_state(db, uid)
    dispatched = []
    monkeypatch.setattr(jobs, "dispatch", dispatched.append)

    remove(admin, old, impact="site_default")
    directory = admin.get("/models/available").json()
    assert directory["default_model_id"] is directory["default_provider_id"] is None
    assert [item["id"] for item in directory["models"]] == [paid["model_id"]]
    assert db.get(ModelBillingSettings, 1, populate_existing=True).default_provider_id is None
    assert chat_submit(admin, conversation).status_code == 422
    assert chat_submit(admin, conversation, retired["model_id"]).status_code == 503
    assert chat_submit(admin, conversation, retired["id"]).status_code == 404
    assert chat_submit(admin, conversation, binding_id).status_code == 404
    assert not dispatched

    class UnexpectedTitleProvider:
        def __init__(self, config):
            pytest.fail("归档后标题任务不得发送原线路，也不得改用其他收费标准模型")

    monkeypatch.setattr(model_client, "OpenAICompatibleChatProvider", UnexpectedTitleProvider)
    jobs.title_run(conversation, sessionmaker(bind=db.get_bind()))
    db.expire_all()
    assert db.get(ConversationTitleTask, UUID(conversation)).status == "skipped"
    saved = db.get(LLMProviderConfig, binding_id)
    assert saved.site_provider_id == old.id and not saved.active and not saved.enabled
    assert saved.base_url == saved.encrypted_api_key == ""
    assert db.scalar(select(func.count()).select_from(ConversationExecution)) == 1
    assert money_state(db, uid) == before
    assert {entry.id: (entry.credits, entry.policy_snapshot) for entry in history} == billed
    messages = admin.get(f"/conversations/{conversation}").json()["messages"]
    assert messages[-1]["content"] == "已完成的旧回答" and messages[-1]["model_id"] == retired["model_id"]

    # 只有明确选择可用标准模型，才允许后续申请与该模型对应的计费预留。
    explicit = chat_submit(admin, conversation, paid["model_id"])
    assert explicit.status_code == 200, explicit.text
    assert len(dispatched) == 1


@pytest.mark.parametrize("operation,other", [("generate", "edit"), ("edit", "generate")])
def test_image_default_removal_rejects_without_falling_back_even_with_same_model_mapping(
    admin_and_members, monkeypatch, operation, other,
):
    admin, db, uid = admin_and_members
    model = CatalogModel(name="收费图片标准模型", capabilities=["image_generation", "image_edit"],
        prices={key: {"unit": "images", "unit_size": 1, "credits_per_unit": "17"}
                for key in ("image_generation", "image_edit")})
    rows = []
    for name in ("legacy", "paid-same-standard"):
        conn = ModelConnection(name=name, base_url="https://images.example/v1", encrypted_api_key="enc:fixture")
        db.add(conn)
        db.flush()
        row = SiteModelProvider(catalog_model=model, name=name, key=name, model=name, connection_id=conn.id,
            enabled=True, supports_chat=False, image_config={"generate": True, "edit": True})
        db.add(row)
        rows.append(row)
    db.flush()
    old, other_mapping = rows
    capability = "image_generation" if operation == "generate" else "image_edit"
    old.legacy_prices = {capability: {"unit": "images", "unit_size": 1, "credits_per_unit": "3"}}
    settings = ImageModelSettings(id=1, version=6, generate_model_id=model.id, edit_model_id=model.id)
    setattr(settings, f"{operation}_legacy_mapping_id", old.id)
    db.add(settings)
    db.commit()
    request = {"operation": operation, "prompt": "只准运行指定的图片模型"}
    if operation == "edit":
        reference = WorkspaceFile(account_id=uid, owner_user_id=uid, path="reference.png",
            created_by=uid, updated_by=uid, content_type="image/png", size_bytes=70, content_hash="fixture")
        reference.versions.append(WorkspaceFileVersion(account_id=uid, version=1,
            created_by=uid, object_key="fixture/reference.png", content_type="image/png",
            size_bytes=70, content_hash="fixture"))
        db.add(reference)
        db.commit()
        request["references"] = [{"id": str(reference.id), "version": 1}]
    path = "/site/admin/image-models"
    quote = admin.post(f"{path}/test-quote", json=request)
    assert quote.status_code == 200, quote.text
    assert Decimal(quote.json()["credits_per_image"]) == 3
    before = money_state(db, uid)
    dispatched = []
    monkeypatch.setattr(image_tasks, "dispatch", dispatched.append)

    remove(admin, old, impact=f"image_{operation}_default")
    current = admin.get(path).json()
    assert current[f"{operation}_model_id"] is None and current[f"{other}_model_id"] == str(model.id)
    assert current["version"] == 7
    assert db.get(SiteModelProvider, other_mapping.id) is not None
    assert getattr(db.get(ImageModelSettings, 1, populate_existing=True), f"{operation}_legacy_mapping_id") is None
    quote = admin.post(f"{path}/test-quote", json=request)
    submit = admin.post("/image-tasks", json={**request, "idempotency_key": str(uuid4())})
    assert quote.status_code == 503, quote.text
    assert submit.status_code == 503, submit.text
    assert not dispatched and db.scalar(select(func.count()).select_from(ImageTask)) == 0
    assert money_state(db, uid) == before


def test_removal_leaves_another_pending_legacy_price_and_releases_only_archived_price_guard(admin_and_members):
    admin, db, uid = admin_and_members
    retired = provider(admin, db, "保留历史价的旧路线", 2)
    survivor = provider(admin, db, "当前路线", model_id=retired["model_id"])
    old = db.get(SiteModelProvider, UUID(retired["id"]))
    live = db.get(SiteModelProvider, UUID(survivor["id"]))
    old_price = {p["capability"]: p for p in prices(3)}
    live_price = {p["capability"]: p for p in prices(7)}
    old.legacy_prices, live.legacy_prices = old_price, live_price
    auto_binding = LLMProviderConfig(account_id=uid, site_provider_id=old.id, key="history-only", name="历史关联",
                                     model=old.model, base_url="", encrypted_api_key="", enabled=True, active=False)
    db.add(auto_binding)
    model = old.catalog_model
    original_prices = deepcopy(model.prices)
    db.commit()
    model_path = f"/site/admin/unified-models/{model.id}"
    old_price_path = f"/site/admin/model-pricing/models/{model.id}"
    draft = {"version": model.version, "sales_multiplier": "1", "prices": {"chat": {
        field: {"unit": "tokens", "unit_size": 1000, "credits_per_unit": "11"} for field in CHAT.values()}}}
    previous = admin.post(f"{model_path}/price-preview", json=draft)
    assert previous.status_code == 200, previous.text
    assert {item["mapping_id"] for item in previous.json()["legacy_conflicts"]} == {str(old.id), str(live.id)}

    preview = remove(admin, old, impact="legacy_prices")
    assert preview["affected_accounts"] == 0
    assert "workspace_binding" not in {item["code"] for item in preview["impacts"]}
    archived = db.get(SiteModelProvider, old.id, execution_options={"include_deleted": True}, populate_existing=True)
    assert archived.legacy_prices == old_price and live.legacy_prices == live_price
    assert db.get(CatalogModel, model.id, populate_existing=True).prices == original_prices
    stale = admin.post(f"{model_path}/price-apply", json={**draft, "confirm_price_conflicts": True,
        "preview_token": previous.json()["preview_token"]})
    assert stale.status_code == 409, stale.text
    response = admin.put(old_price_path, json={"version": model.version, "policies": prices(9)})
    assert response.status_code == 409, response.text
    fresh = admin.post(f"{model_path}/price-preview", json=draft)
    assert fresh.status_code == 200, fresh.text
    assert {item["mapping_id"] for item in fresh.json()["legacy_conflicts"]} == {str(live.id)}
    confirmed = admin.post(f"{model_path}/price-apply", json={**draft, "confirm_price_conflicts": True,
        "preview_token": fresh.json()["preview_token"]})
    assert confirmed.status_code == 200, confirmed.text
    updated = admin.put(old_price_path, json={"version": confirmed.json()["version"], "policies": prices(9)})
    assert updated.status_code == 200, updated.text
    assert archived.legacy_prices == old_price
    assert db.get(LLMProviderConfig, auto_binding.id, populate_existing=True).site_provider_id == old.id
