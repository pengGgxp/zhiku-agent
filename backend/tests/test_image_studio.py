from datetime import timedelta
from decimal import Decimal
import pytest
from uuid import UUID, uuid4

from sqlalchemy import select

from app.models import ImageModelOption, ImageTask, UserCreditAccount
from test_auth import register
from test_image_tasks import configure, png
from test_resources import resource_store, upload


def test_studio_models_by_operation_and_publication(accounts, monkeypatch):
    from app.models import CatalogModel, ModelConnection, SiteModelProvider
    from test_model_connections import model

    client, db, _ = configure(accounts, monkeypatch)
    connection = db.scalar(select(ModelConnection))
    c = {"id": str(connection.id), "version": connection.version}
    original = db.scalar(select(CatalogModel).where(CatalogModel.name == "Test images"))
    extra = [CatalogModel(name=name, capabilities=original.capabilities, prices=original.prices)
             for name in ("Sunburst", "Flare")]
    db.add_all(extra)
    db.commit()
    response = client.post(f"/site/admin/model-connections/{c['id']}/models", json={
        "connection_version": c["version"], "models": [
            {**model(c, item.name, model_id=str(item.id), enabled=True), "supports_chat": False,
             "image_config": {"generate": True, "edit": True}} for item in extra]})
    assert response.status_code == 201, response.text
    flare = db.scalar(select(SiteModelProvider).where(SiteModelProvider.model_id == extra[1].id))
    extra[1].technical_parameters = {"image_config": flare.image_config}
    flare.image_config = {}
    db.commit()
    mappings = client.get("/site/admin/model-mappings").json()
    inherited = next(row for row in mappings if row["model_id"] == str(extra[1].id))
    assert inherited["inherits_image"] and inherited["image_operations"] == ["generate", "edit"]
    path = "/site/admin/image-models/options"
    settings = client.get(path).json()
    options = [{"model_id": item["model_id"], "operation": item["operation"]} for item in settings["options"]]
    options.extend({"model_id": str(item.id), "operation": "generate"} for item in extra)
    saved = client.put(path, json={"version": settings["version"], "options": options})
    assert saved.status_code == 200, saved.text

    def visible():
        return {(row["model_name"], row["operation"]) for row in client.get("/image-studio/models").json()["models"]}

    assert visible() == {("Test images", "generate"), ("Test images", "edit"),
                         ("Sunburst", "generate"), ("Flare", "generate")}
    flare.published = False
    db.commit()
    assert ("Flare", "generate") not in visible()
    assert ("Sunburst", "generate") in visible()


@pytest.mark.parametrize("enabled", [True, False])
@pytest.mark.parametrize("action", ["generate", "optimize"])
@pytest.mark.parametrize("studio", ["image", "video"])
def test_prompt_usage(accounts, monkeypatch, enabled, action, studio):
    from test_shared_providers import setup_site, provider
    from app.models import ModelBillingSettings, UsageEvent
    from app.model_runtime.client import OpenAICompatibleChatProvider, LLMUsage
    client, db, identity = setup_site(accounts, monkeypatch)
    provider(client)
    db.get(ModelBillingSettings, 1).enabled = enabled
    account = db.get(UserCreditAccount, UUID(identity["user"]["id"]))
    account.balance = 100
    db.commit()
    calls = []

    def complete(self, messages):
        calls.append(messages)
        self.last_usage = LLMUsage(prompt_tokens=100, completion_tokens=20)
        return "逆光下的帆船"

    monkeypatch.setattr(OpenAICompatibleChatProvider, "complete", complete)
    model = client.get("/models/available").json()["providers"][0]
    payload = dict(model_id=model["id"], request_id=str(uuid4()), rates={}, references=1,
                   action=action, text="帆船")
    url = f"/{studio}-studio/prompt"
    if studio == "video":
        payload["source"] = "原片"
    assert client.post(url, json=payload).status_code == 409
    payload["rates"] = model["prices"]["chat"]
    # 首次已结算但客户端没有收到响应，只能用原请求号重试。
    assert client.post(url, json=payload).status_code == 200
    db.refresh(account)
    charged = 100 - account.balance
    replay = client.post(url, json=payload)
    assert replay.status_code == 409
    assert replay.json()["detail"]["code"] == "prompt_already_accepted"
    assert len(calls) == 1
    if studio == "video":
        assert "镜头运动" in calls[0][0]["content"] and "原片" in calls[0][1]["content"]
    db.refresh(account)
    assert 100 - account.balance == charged > 0
    assert sum(db.scalars(select(UsageEvent.units))) == 120

    response = client.post(url, json={**payload, "request_id": str(uuid4())})
    assert response.status_code == 200, response.text
    assert response.json()["text"] == "逆光下的帆船"
    assert len(calls) == 2
    db.refresh(account)
    assert 100 - account.balance == 2 * charged == 2 * Decimal(response.json()["credits"])
    assert sum(db.scalars(select(UsageEvent.units))) == 240


def test_studio_confirm_and_replay(accounts, monkeypatch):
    client, db, identity = configure(accounts, monkeypatch)
    account = db.get(UserCreditAccount, UUID(identity["user"]["id"]))
    before = account.balance
    base = '/image-studio'
    models = client.get(base + '/models').json()['models']
    model = next(item for item in models if item['operation'] == 'generate')
    spec = model['specs'][0]
    body = dict(model_id=model['model_id'], count=1,
                size=spec['size'], quality=spec['quality'])
    quote = client.post(base + '/quote', json={"items": [body] * 8})
    assert quote.status_code == 200, quote.text
    assert quote.json() == {"total_credits": "26", "credits": ["3.25"] * 8}
    batch = dict(idempotency_key=str(uuid4()), items=[dict(body, prompt=f"水彩{i}", confirmed_credits="3.25") for i in range(8)])
    batch["items"][-1]["confirmed_credits"] = "900"
    assert client.post(base + '/tasks', json=batch).status_code == 409
    assert db.scalar(select(ImageTask)) is None
    assert account.balance == before
    batch["items"][-1]["confirmed_credits"] = "3.25"
    account.balance = Decimal("25")
    db.commit()
    assert client.post(base + '/tasks', json=batch).status_code == 402
    assert account.balance == 25 and db.scalar(select(ImageTask)) is None
    account.balance = before
    db.commit()
    result = client.post(base + '/tasks', json=batch)
    assert result.status_code == 202, result.text
    assert client.post(base + '/tasks', json=batch).json() == result.json()
    assert len({item["task_id"] for item in result.json()}) == 8
    assert account.balance == before - 26
    assert client.get(f"{base}/batches/{batch['idempotency_key']}").json() == result.json()
    queued = db.scalar(select(ImageTask))
    queued.updated_at -= timedelta(minutes=2)
    db.commit()
    dispatched = []
    monkeypatch.setattr("app.images.tasks.dispatch", dispatched.append)
    for _ in range(2):
        assert client.get(f"{base}/batches/{batch['idempotency_key']}").status_code == 200
    assert dispatched == [queued.id]
    client.post(f"/image-tasks/{result.json()[2]['task_id']}/cancel")
    assert account.balance == before - Decimal("22.75")
    option = db.scalar(select(ImageModelOption).where(ImageModelOption.operation == 'generate'))
    option.user_selectable = False
    db.commit()
    assert all(m['operation'] != 'generate' for m in client.get(base + '/models').json()['models'])
    batch['idempotency_key'] = str(uuid4())
    assert client.post(base + '/tasks', json=batch).status_code == 403
    assert client.post('/image-tasks', json=dict(body, prompt="图", idempotency_key=str(uuid4()))).status_code == 403
    assert client.post(base + '/quote', json={"items": [body]}).status_code == 403


def test_studio_reference_limits_and_access(accounts, monkeypatch, resource_store):
    client, db, identity = configure(accounts, monkeypatch, config={"edit": True, "max_references": 2, "max_count": 2})
    other = accounts[0][1]
    register(other, "other@example.com")
    model, = client.get("/image-studio/models").json()["models"]
    spec, = model["specs"]
    assert spec["max_references"] == 2
    refs = [{"id": upload(client, f"{i}.png", png())["id"], "version": 1} for i in range(3)]
    body = dict(model_id=model["model_id"], size=spec["size"], quality=spec["quality"], count=2, references=refs)
    assert client.post("/image-studio/quote", json={"items": [body]}).status_code == 422
    body["references"] = refs[:2]
    assert client.post("/image-studio/quote", json={"items": [body]}).json()["total_credits"] == "6.5"
    key = str(uuid4())
    batch = dict(idempotency_key=key, items=[dict(body, prompt="组合", confirmed_credits="6.5")])
    assert other.post("/image-studio/tasks", json=batch).status_code in (403, 404)
    assert db.scalar(select(ImageTask)) is None
    result = client.post("/image-studio/tasks", json=batch)
    assert result.status_code == 202, result.text
    assert db.scalar(select(ImageTask)).payload["operation"] == "edit"
    assert other.get(f"/image-studio/batches/{key}").status_code == 404
    batch["items"][0]["prompt"] = "修改"
    assert client.post("/image-studio/tasks", json=batch).status_code == 409


def test_work_batch_pins_reference_and_keeps_old_delivery(accounts, monkeypatch, resource_store):
    from sqlalchemy.orm import sessionmaker
    from app.images import adapters, tasks

    client, db, _ = configure(accounts, monkeypatch)
    model = next(m for m in client.get("/image-studio/models").json()["models"] if m["operation"] == "edit")
    spec = model["specs"][0]
    item = upload(client, "frame.png", png())
    ref = {k: item[k] for k in ("id", "version", "revision")}
    state = {"prompt": "海报", "refs": [{**ref, "name": "frame.png"}]}
    work = client.post("/workbench/image/works", json={"title": "海报", "state": state}).json()
    target = {k: work[k] for k in ("work_id", "version")}
    body = dict(model_id=model["model_id"], size=spec["size"], quality=spec["quality"], prompt="海报",
                references=[ref], count=1, confirmed_credits="3.25")
    batch = dict(idempotency_key=str(uuid4()), target=target, items=[body])
    monkeypatch.setattr(adapters, "generate", lambda *_: ([(png(), "image/png")], "image", {"images": 1}))
    factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False)
    task, = client.post("/image-studio/tasks", json=batch).json()
    tasks.run(task["task_id"], factory)
    result, = client.get("/image-studio/batches", params={"work_id": target["work_id"]}).json()["items"]
    assert result["work_version"] == 1 and result["status"] == "completed"
    assert client.get("/image-studio/batches", params={"work_id": str(uuid4())}).json()["items"] == []
    assert client.get(result["files"][0]["download_url"]).content == png()
    batch["idempotency_key"] = str(uuid4())
    late, = client.post("/image-studio/tasks", json=batch).json()
    objects, _ = resource_store
    objects[next(k for k in objects if k.endswith("frame.png"))] = b"new"
    tasks.run(late["task_id"], factory)
    assert client.get("/image-tasks/" + late["task_id"]).json()["status"] == "failed"
    file = result["files"][0]
    base = "/workbench/image/works"
    assert client.get(base).json()["items"][0]["cover"] == file
    assert file["revision"].startswith("wb:image:")
    assert client.get(file["download_url"].replace("/image/", "/video/")).status_code == 404
    ref = {k: file[k] for k in ("id", "version", "revision")}
    new = client.post(base, json={"title": "副本", "state": {"prompt": "", "refs": [dict(ref, name="副本")]}}).json()
    frame = client.post("/video-studio/from-image/" + file["id"])
    assert frame.status_code == 201, frame.text
    video = frame.json()["state"]["assets"]["首帧"]
    assert video["revision"].startswith("wb:video:")
    discard = f"{base}/{work['work_id']}/candidates/{file['id']}"
    assert client.delete(discard + "?version=2").status_code == 409
    assert client.delete(discard + "?version=1").is_success
    assert client.get(file["download_url"]).content == png()
    assert client.delete(f"{base}/{new['work_id']}?version=1").is_success
    assert client.get(file["download_url"]).status_code == 404
    assert client.get(f"/workbench/video/files/{video['id']}/download").content == png()
