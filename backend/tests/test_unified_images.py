"""验证统一图片线路与按有效图片结算，不发出真实上游请求。"""
from decimal import Decimal
from uuid import UUID, uuid4

import httpx
import pytest
from sqlalchemy import func, select
from sqlalchemy.orm import sessionmaker

from app.billing.credits import authorization_hold
from app.files import cache, workspace
from app.images import adapters, tasks
from app.images import tools as image_tools
from app.model_catalog import providers
from app.model_catalog.capabilities import ImageConfig
from app.models import (BillingSnapshot, CatalogModel, CreditLedgerEntry, ImageModelOption, ImageModelSettings, ImageTask,
                        LoginSession, ModelConnection, SiteModelProvider, UsageEvent, User, UserCreditAccount,
                        UserModelPolicy)
from test_auth import accounts
from test_image_adapters import encoded_image
from test_image_tasks import png
from test_shared_providers import setup_site


def image_rate(value):
    return {"unit": "images", "unit_size": 1, "credits_per_unit": value}


@pytest.fixture
def configured(accounts, monkeypatch):
    client, db, identity = setup_site(accounts, monkeypatch)
    uid = UUID(identity["user"]["id"])
    edit_price = {"unit": "spec", "unit_size": 1, "specs": [
        {"key": "1024x1024:standard", "label": "标准", "unit_size": 1, "credits_per_unit": "7"}]}
    model = CatalogModel(name="标准图片", capabilities=["image_generation", "image_edit"],
        prices={"image_generation": image_rate("2"), "image_edit": edit_price},
        cost_prices={"image_generation": image_rate("0.5")}, sales_multiplier=Decimal("1.5"))
    db.add(model)
    db.flush()
    db.add(ImageModelOption(operation="generate", model_id=model.id, user_selectable=True, agent_selectable=False))
    for name, priority, cost in (("primary", 100, "2"), ("backup", 90, "4")):
        connection = ModelConnection(name=name, base_url=f"https://{name}.example/v1",
            encrypted_api_key=f"enc:{name}-secret", enabled=True, default_multiplier=Decimal(cost))
        db.add(connection)
        db.flush()
        db.add(SiteModelProvider(model_id=model.id, connection_id=connection.id, key=name, name=name,
            model=f"{name}-upstream", enabled=True, published=True, supports_chat=False, priority=priority,
            image_config={"generate": True, "edit": True, "max_count": 3}))
    db.commit()
    monkeypatch.setattr(providers, "_encrypt_api_key", lambda value: f"enc:{value}")
    monkeypatch.setattr(tasks, "dispatch", lambda _: None)
    monkeypatch.setattr(workspace, "upload_fileobj", lambda *_: None)
    return client, db, uid, model


@pytest.mark.parametrize("first,expected_status,expected_hosts,units", [
    (401, "partial", ["primary.example", "backup.example"], 1),
    (429, "partial", ["primary.example", "backup.example"], 1),
    (403, "failed", ["primary.example"], 0),
    (500, "uncertain", ["primary.example"], None),
    ("read_timeout", "uncertain", ["primary.example"], None),
    (200, "partial", ["primary.example"], 1),
])
def test_worker_fallback_and_settlement(configured, monkeypatch, first, expected_status, expected_hosts, units):
    client, db, uid, model = configured
    request = {"prompt": "synthetic sample", "count": 2, "model_id": str(model.id), "idempotency_key": str(uuid4())}
    before = db.get(UserCreditAccount, uid).balance
    result = client.post("/image-tasks", json=request)
    assert result.status_code == 202, result.text
    identifier = UUID(result.json()["task_id"])
    assert result.json()["model_id"] == str(model.id)
    assert client.post("/image-tasks", json=request).json()["task_id"] == str(identifier)
    assert client.post("/image-tasks", json={**request, "prompt": "another"}).status_code == 409
    assert db.get(UserCreditAccount, uid).balance == before - 6
    # 受理后的售价修改不影响预留与实际结算。
    model.sales_multiplier = Decimal("9")
    model.version += 1
    db.commit()
    hosts = []

    def respond(req):
        hosts.append(req.url.host)
        if first == "read_timeout":
            raise httpx.ReadTimeout("synthetic read timeout", request=req)
        if len(hosts) == 1 and first != 200:
            return httpx.Response(first, json={"message": "private supplier detail"})
        return httpx.Response(200, json={"data": [{"b64_json": encoded_image()}, {"b64_json": "invalid"}]})

    factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False)
    with httpx.Client(transport=httpx.MockTransport(respond)) as fake:
        monkeypatch.setattr(adapters.httpx, "stream", fake.stream)
        tasks.run(identifier, factory)
        tasks.run(identifier, factory)
    db.expire_all()
    result = client.get(f"/image-tasks/{identifier}")
    assert result.json()["status"] == expected_status, result.text
    assert hosts == expected_hosts
    assert all(value not in result.text for value in ("upstream", "secret", "private supplier", ".example", "used_cost"))
    events = db.scalars(select(UsageEvent).where(UsageEvent.request_id == identifier)).all()
    if units is None:
        assert not events
        assert not db.get(ImageTask, identifier).settled
    else:
        assert len(events) == 1
        assert events[0].units == units and events[0].credits == 3 * units
        assert db.get(UserCreditAccount, uid).balance == before - 3 * units
        snapshot = db.scalar(select(BillingSnapshot).where(BillingSnapshot.request_id == identifier))
        assert snapshot.status == "complete"
        if units:
            assert Decimal(events[0].policy_snapshot["cost_credits_per_unit"]) == (2 if len(hosts) == 2 else 1)


def test_backup_cannot_change_output_spec(configured, monkeypatch):
    client, db, _, model = configured
    backup = db.scalar(select(SiteModelProvider).where(SiteModelProvider.key == "backup"))
    backup.image_config = {**backup.image_config, "default_quality": "high"}
    db.commit()
    response = client.post("/image-tasks", json={"prompt": "synthetic sample", "model_id": str(model.id),
        "idempotency_key": str(uuid4())})
    assert response.status_code == 202, response.text
    identifier = UUID(response.json()["task_id"])
    seen = []

    def respond(req):
        seen.append(req.url.host)
        return httpx.Response(429)

    with httpx.Client(transport=httpx.MockTransport(respond)) as fake:
        monkeypatch.setattr(adapters.httpx, "stream", fake.stream)
        tasks.run(identifier, sessionmaker(bind=db.get_bind(), expire_on_commit=False))
    db.expire_all()
    assert seen == ["primary.example"]
    assert db.get(ImageTask, identifier).charged_credits == 0
    assert db.get(ImageTask, identifier).status == "failed"


def test_tool_does_not_hide_primary_spec_or_change_it_during_fallback(configured, monkeypatch):
    from test_agent_inline_tools import invocation
    from test_resources import access_for
    from types import SimpleNamespace

    client, db, uid, model = configured
    db.add(ImageModelSettings(id=1, version=1, generate_model_id=model.id))
    primary = db.scalar(select(SiteModelProvider).where(SiteModelProvider.key == "primary"))
    primary.image_config = {**primary.image_config, "specs": [
        {"operation": "generate", "size": "1024x1024", "quality": "standard"},
        {"operation": "generate", "size": "1024x1536", "quality": "standard"}]}
    db.commit()

    actor = access_for(client, db)
    tool, _ = invocation(db, actor)
    factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False)
    runtime = SimpleNamespace(factory=factory, access=actor, request_id=tool.request_id)
    props = image_tools.tools(db, actor)[0]["function"]["parameters"]["properties"]
    assert set(props["specification"]["enum"]) == {"1024x1024:standard", "1024x1536:standard"}

    sent = []
    def respond(request):
        import json
        sent.append((request.url.host, json.loads(request.content)["size"]))
        return httpx.Response(429)

    before = db.get(UserCreditAccount, uid).balance
    with httpx.Client(transport=httpx.MockTransport(respond)) as fake:
        monkeypatch.setattr(adapters.httpx, "stream", fake.stream)
        result = image_tools.execute(runtime, "generate_image", {"prompt": "制作竖版海报", "specification": "1024x1536:standard"},
            agent_tool_execution_id=tool.id)
    assert result["status"] == "failed" and Decimal(result["credits"]) == 0
    assert sent == [("primary.example", "1024x1536")]
    db.expire_all()
    assert db.get(UserCreditAccount, uid).balance == before


def test_agent_tool_exposes_only_authorized_image_models(configured):
    client, db, _uid, model = configured
    from types import SimpleNamespace
    from test_agent_inline_tools import invocation
    from test_resources import access_for
    actor = access_for(client, db)
    db.add(ImageModelSettings(id=1, version=1, generate_model_id=model.id))
    option = db.get(ImageModelOption, ("generate", model.id))
    option.agent_selectable, option.user_selectable = True, False
    option.description = "Portraits"
    db.commit()
    props = image_tools.tools(db, actor)[0]["function"]["parameters"]["properties"]
    assert props["model_id"]["enum"] == [str(model.id), model.name]
    db.scalar(select(ImageModelOption).where(ImageModelOption.model_id == model.id)).agent_selectable = False
    db.commit()
    assert "model_id" not in image_tools.tools(db, actor)[0]["function"]["parameters"]["properties"]
    tool, _ = invocation(db, actor)
    runtime = SimpleNamespace(factory=sessionmaker(bind=db.get_bind()), access=actor, request_id=tool.request_id)
    for value in (model.name, str(model.id)):
        response = image_tools.execute(runtime, "generate_image", {"prompt": "海报", "model_id": value},
            agent_tool_execution_id=tool.id)
        assert response["error_code"] == "image_arguments"
    assert db.scalar(select(ImageTask)) is None


def test_worker_never_sends_to_unpublished_saved_candidates(configured, monkeypatch):
    client, db, uid, model = configured
    before = db.get(UserCreditAccount, uid).balance
    response = client.post("/image-tasks", json={"prompt": "synthetic sample", "model_id": str(model.id),
        "idempotency_key": str(uuid4())})
    assert response.status_code == 202, response.text
    identifier = UUID(response.json()["task_id"])
    for line in db.scalars(select(SiteModelProvider).where(SiteModelProvider.model_id == model.id)):
        line.published = False
    db.commit()
    monkeypatch.setattr(adapters.httpx, "stream", lambda *_a, **_kw: pytest.fail("已取消发布的图片线路不得发送"))
    tasks.run(identifier, sessionmaker(bind=db.get_bind(), expire_on_commit=False))
    db.expire_all()
    assert db.get(ImageTask, identifier).status == "failed"
    assert db.get(ImageTask, identifier).charged_credits == 0
    assert db.get(UserCreditAccount, uid).balance == before


def test_defaults_and_independent_edit_spec(configured, monkeypatch):
    client, db, uid, model = configured
    default = client.put("/site/admin/image-models", json={"version": 0, "generate_model_id": str(model.id),
        "edit_model_id": str(model.id)})
    assert default.status_code == 200, default.text
    monkeypatch.setattr(workspace, "resolve_input", lambda *_: (None, type("FileVersion", (), {"content_type": "image/png"})()))
    request = {"prompt": "synthetic edit", "operation": "edit", "references": [{"id": str(uuid4()), "version": 1}],
               "idempotency_key": str(uuid4())}
    result = client.post("/image-tasks", json=request)
    assert result.status_code == 202, result.text
    identifier = UUID(result.json()["task_id"])
    task = db.get(ImageTask, identifier)
    assert task.held_credits == Decimal("10.5")
    assert client.post("/image-tasks", json={**request, "idempotency_key": str(uuid4()), "size": "invalid"}).status_code == 422
    monkeypatch.setattr(cache, "read_bytes", lambda *_: png())

    def respond(req):
        assert req.url.path == "/v1/images/edits"
        assert b'name="image"' in req.read()
        assert png() in req.content
        return httpx.Response(200, json={"data": [{"b64_json": encoded_image()}]})

    factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False)
    with httpx.Client(transport=httpx.MockTransport(respond)) as fake:
        monkeypatch.setattr(adapters.httpx, "stream", fake.stream)
        tasks.run(identifier, factory)
    db.expire_all()
    assert db.get(ImageTask, identifier).status == "completed"
    event = db.scalar(select(UsageEvent).where(UsageEvent.request_id == identifier))
    assert (event.capability, event.units, event.credits) == ("image_edit", 1, Decimal("10.5"))


@pytest.mark.parametrize("operation,expected", [("generate", "3.75"), ("edit", "13.125"), ("free", "0")])
def test_admin_test_quote_matches_admission(configured, monkeypatch, operation, expected):
    client, db, uid, model = configured
    if operation == "free":
        model.prices = {**model.prices, "image_generation": image_rate("0")}
        operation = "generate"
    db.add(UserModelPolicy(user_id=uid, available_models=[str(model.id)], billing_multiplier_percent=125))
    db.add(ImageModelSettings(id=1, version=1, generate_model_id=model.id, edit_model_id=model.id))
    db.commit()
    balance = db.get(UserCreditAccount, uid).balance
    ledger_count = db.scalar(select(func.count()).select_from(CreditLedgerEntry))
    prompt = {"operation": operation, "prompt": "one image"}
    if operation == "edit":
        prompt["references"] = [{"id": str(uuid4()), "version": 1}]
        monkeypatch.setattr(workspace, "resolve_input", lambda *_: (None, type("FileVersion", (), {"content_type": "image/png"})()))

    def forbidden(*_args, **_kwargs):
        pytest.fail("只读报价不能调用供应商或派发任务")

    with monkeypatch.context() as isolated:
        isolated.setattr(tasks, "dispatch", forbidden)
        isolated.setattr(adapters, "generate", forbidden)
        response = client.post("/site/admin/image-models/test-quote", json=prompt)
        assert response.status_code == 200, response.text
        assert response.json() == {"model_id": str(model.id), "model_name": model.name, "size": "1024x1024",
            "quality": "standard", "credits_per_image": expected}
        assert client.post("/site/admin/image-models/test-quote", json={**prompt, "model_id": str(model.id)}).status_code == 422
    db.expire_all()
    assert db.get(UserCreditAccount, uid).balance == balance
    assert db.scalar(select(func.count()).select_from(CreditLedgerEntry)) == ledger_count
    for table in (ImageTask, BillingSnapshot, UsageEvent):
        assert db.scalar(select(func.count()).select_from(table)) == 0
    submitted = client.post("/image-tasks", json={**prompt, "idempotency_key": str(uuid4())})
    assert submitted.status_code == 202, submitted.text
    task = db.get(ImageTask, UUID(submitted.json()["task_id"]))
    assert task.held_credits == Decimal(expected)
    assert (task.payload["size"], task.payload["quality"]) == (response.json()["size"], response.json()["quality"])


def test_admin_test_quote_requires_admin(configured):
    client, db, uid, _ = configured
    user = db.get(User, uid)
    user.is_site_admin = False
    db.commit()
    assert client.post("/site/admin/image-models/test-quote", json={"prompt": "one image"}).status_code == 403


def test_migrated_legacy_default_keeps_original_price_without_fallback(configured):
    from pathlib import Path
    from runpy import run_path

    client, db, _, model = configured
    primary = db.scalar(select(SiteModelProvider).where(SiteModelProvider.key == "primary"))
    backup = db.scalar(select(SiteModelProvider).where(SiteModelProvider.key == "backup"))
    migration = Path(__file__).resolve().parents[1] / "alembic" / "versions" / "0089_unified_model_contract.py"
    plan = run_path(str(migration))["plan_prices"]
    def before_migration(mapping, rate):
        return {"id": mapping.id, "supports_chat": False, "factor": Decimal("1"), "image_config": {
            "generate": True, "specs": [{"operation": "generate", "size": "1024x1024", "quality": "standard",
                "credits_per_image": rate, "cost_per_image": "1.25"}]}}
    _, _, _, legacy, costs = plan({}, [before_migration(primary, "4.25"), before_migration(backup, "8")])
    for mapping in (primary, backup):
        mapping.legacy_prices = legacy[mapping.id]
        mapping.legacy_cost_prices = costs[mapping.id]
    db.add(ImageModelSettings(id=1, version=1, generate_model_id=model.id, generate_legacy_mapping_id=primary.id))
    db.commit()
    saved = client.put("/site/admin/image-models", json={"version": 1, "generate_model_id": str(model.id)})
    assert saved.status_code == 200, saved.text
    quote = client.post("/site/admin/image-models/test-quote", json={"prompt": "preserved price"})
    assert quote.status_code == 200, quote.text
    assert quote.json()["credits_per_image"] == "4.25"
    request = {"prompt": "preserved price", "idempotency_key": str(uuid4())}
    response = client.post("/image-tasks", json=request)
    assert response.status_code == 202, response.text
    task = db.get(ImageTask, UUID(response.json()["task_id"]))
    assert task.held_credits == Decimal("4.25")
    assert [route["mapping_id"] for route in task.snapshot["candidates"]] == [str(primary.id)]
    assert response.json()["model_id"] == str(model.id)


@pytest.mark.parametrize("published", [True, False], ids=["published", "unpublished"])
def test_preexisting_queued_task_checks_publication_and_keeps_legacy_snapshot(configured, monkeypatch, published):
    client, db, uid, _ = configured
    primary = db.scalar(select(SiteModelProvider).where(SiteModelProvider.key == "primary"))
    connection = db.get(ModelConnection, primary.connection_id)
    token = db.scalar(select(LoginSession.token_hash).where(LoginSession.user_id == uid))
    identifier, key = uuid4(), str(uuid4())
    admission_balance = db.get(UserCreditAccount, uid).balance
    authorization_hold(db, uid, uid, identifier, Decimal("5.75"))
    db.add(ImageTask(id=identifier, account_id=uid, actor_user_id=uid, model_id=primary.id,
        session_hash=token, idempotency_key=key, content_hash="legacy", status="queued",
        payload={"operation": "generate", "prompt": "legacy", "size": "1024x1024", "quality": "standard",
                 "count": 1, "references": []},
        snapshot={"connection_id": str(connection.id), "protocol": "openai_images", "base_url": connection.base_url,
                  "timeout": 60, "rate": "5.75", "model_version": 1, "model": primary.model},
        encrypted_credentials=connection.encrypted_api_key, held_credits=Decimal("5.75")))
    db.commit()
    # 模拟受理后的配置变更；旧快照不比对版本，但必须重新检查发布状态。
    primary.published = published
    primary.version += 1
    connection.version += 1
    db.commit()
    seen = []

    def produce(snapshot, secret, payload, references):
        seen.append(snapshot["model"])
        return [(png(), "image/png")], "legacy-request", {}

    monkeypatch.setattr(adapters, "generate", produce)
    factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False)
    tasks.run(identifier, factory)
    tasks.run(identifier, factory)
    db.expire_all()
    assert seen == ([primary.model] if published else [])
    charged = Decimal("5.75") if published else Decimal(0)
    assert db.get(UserCreditAccount, uid).balance == admission_balance - charged
    task = db.get(ImageTask, identifier)
    assert task.settled and task.charged_credits == charged
    event = db.scalars(select(UsageEvent).where(UsageEvent.request_id == identifier)).one()
    assert event.units == int(published) and event.credits == charged
    user = client.get(f"/image-tasks/{identifier}")
    assert user.json()["status"] == ("completed" if published else "failed")
    assert primary.model not in user.text


def test_simplified_preset_validates_default_even_without_specs(monkeypatch):
    from app.images import presets

    base = {"generate": True, "preset_id": "gpt-image-1", "preset_revision": 1, "default_quality": "low"}
    assert ImageConfig.model_validate(base).specs == []
    with pytest.raises(ValueError, match="默认规格"):
        ImageConfig.model_validate({**base, "default_quality": "unknown"})
    current = presets.find("gpt-image-1")
    monkeypatch.setattr(presets, "find", lambda _: {**current, "operations": ["generate"]})
    with pytest.raises(ValueError, match="默认规格"):
        ImageConfig.model_validate({**base, "edit": True})
