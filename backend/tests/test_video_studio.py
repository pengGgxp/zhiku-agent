from uuid import UUID, uuid4

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from app.models import UsageEvent, UserCreditAccount
from app.videos import tasks
from test_auth import register
from test_image_tasks import png
from test_model_connections import connection, model
from test_resources import resource_store, upload
from test_shared_providers import setup_site


@pytest.fixture
def studio(accounts, monkeypatch, resource_store):
    client, db, identity = setup_site(accounts, monkeypatch)
    c = connection(client)
    created = client.post("/site/admin/unified-models", json={
        "name": "Video", "model_key": "my-video", "capabilities": ["video_generation", "video_edit"],
        "technical_parameters": {"video_config": {"seconds": [4, 8]}},
        "prices": {"video_generation": {"credits_per_unit": "1.25"}, "video_edit": {"credits_per_unit": "3"}}})
    assert created.status_code == 201, created.text
    identifier = created.json()["id"]
    saved = client.post(f"/site/admin/model-connections/{c['id']}/models", json={"connection_version": 1,
        "models": [{**model(c, enabled=True), "model_id": identifier, "supports_chat": False}]})
    assert saved.status_code == 201, saved.text
    monkeypatch.setattr(tasks, "dispatch", lambda *_: None)
    calls = []

    def handle(req):
        calls.append(req)
        if req.url.path.endswith("/content"):
            return httpx.Response(200, content=b"\0\0\0\x18ftypisom00000000")
        return httpx.Response(200, json={"id": "video_123", "status": "completed"})

    original = tasks.client_for

    def local(*args):
        with original(*args) as configured:
            return httpx.Client(base_url=configured.base_url, transport=httpx.MockTransport(handle))

    monkeypatch.setattr(tasks, "client_for", local)
    payload = {"model_id": identifier, "seconds": 4, "size": "1280x720"}
    factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False)
    return client, db, UUID(identity["user"]["id"]), payload, factory, calls


def test_catalog_generation(studio, accounts, monkeypatch):
    client, db, owner, options, factory, calls = studio
    account = db.get(UserCreditAccount, owner)
    balance = account.balance
    models = client.get("/video-studio/models").json()["models"]
    assert len(models) == 2 and models[0]["seconds"] == [4, 8]
    assert client.post("/video-studio/quote", json={**options, "seconds": 12}).status_code == 422
    quote = client.post("/video-studio/quote", json=options).json()
    assert float(quote["credits"]) == 5
    url = "/video-studio/tasks"
    payload = dict(options, prompt="海浪", request_id=str(uuid4()), confirmed_credits="5")
    assert client.post(url, json={**payload, "confirmed_credits": "4"}).status_code == 409
    result = client.post(url, json=payload)
    assert result.status_code == 202, result.text
    identifier = result.json()["task_id"]
    assert client.post(url, json=payload).json()["task_id"] == identifier
    assert client.post(url, json={**payload, "prompt": "other"}).status_code == 409
    path = url + "/" + identifier
    (_, other, _), _ = accounts
    register(other, "video-other@example.com")
    assert other.get(path).status_code == other.post(path + "/cancel").status_code == 404
    tasks.run(identifier, factory)
    assert client.post(path + "/cancel").status_code == 409
    tasks.run(identifier, factory)
    with monkeypatch.context() as m:
        m.setattr(tasks, "stage_generated_file", lambda *_a, **_kw: 1 / 0)
        tasks.run(identifier, factory)
    assert client.get(path).json()["status"] == "save_failed"
    assert client.post(path + "/resume").status_code == 200
    tasks.run(identifier, factory)
    tasks.run(identifier, factory)
    result = client.get(path).json()
    assert result["status"] == "completed", result
    assert result["resource"]["content_type"] == "video/mp4"
    assert [r.method for r in calls] == ["POST", "GET", "GET", "GET"]
    assert calls[0].headers["content-type"].startswith("multipart/form-data;")
    assert b'name="seconds"\r\n\r\n4' in calls[0].content
    db.refresh(account)
    assert account.balance == balance - 5
    assert list(db.scalars(select(UsageEvent.units))) == [4]


@pytest.mark.parametrize("edit", [True, False])
def test_source_and_cancel(studio, edit):
    client, db, owner, options, factory, calls = studio
    before = db.get(UserCreditAccount, owner).balance
    file = upload(client, "movie.mp4", b"test movie") if edit else upload(client, "frame.png", png())
    if edit:
        options = {"model_id": options["model_id"]}
    ref = {k: file[k] for k in ("id", "version", "revision")}
    options["video" if edit else "first_frame"] = ref
    payload = dict(options, prompt="旋转", request_id=str(uuid4()), confirmed_credits="3" if edit else "5")
    url = "/video-studio/tasks"
    revision = ref["revision"]
    ref["revision"] = "stale"
    assert client.post(url, json=payload).status_code == 409
    ref["revision"] = revision
    result = client.post(url, json=payload)
    assert result.status_code == 202, result.text
    identifier = result.json()["task_id"]
    assert client.post(f"{url}/{identifier}/cancel").json()["status"] == "cancelled"
    tasks.run(identifier, factory)
    db.expire_all()
    assert not calls and db.get(UserCreditAccount, owner).balance == before
    payload["request_id"] = str(uuid4())
    tasks.run(client.post(url, json=payload).json()["task_id"], factory)
    assert calls[0].url.path.endswith("/videos/edits" if edit else "/videos")
    assert (b'name="video"' if edit else b'name="input_reference"') in calls[0].content


def test_uncertain_submission(studio, monkeypatch):
    client, db, owner, options, factory, calls = studio
    identifier = client.post("/video-studio/tasks", json=dict(options, prompt="雨", request_id=str(uuid4()),
                             confirmed_credits="5")).json()["task_id"]
    def timeout(*_):
        calls.append("submitted")
        raise httpx.ReadTimeout("timeout")
    monkeypatch.setattr(tasks.openai, "submit", timeout)
    tasks.run(identifier, factory)
    tasks.run(identifier, factory)
    assert calls == ["submitted"]
    assert client.get("/video-studio/tasks/" + identifier).json()["status"] == "uncertain"


def test_agent_and_user_share_history(studio):
    from types import SimpleNamespace
    from app.integrations.business_tools import collect
    from app.models import Conversation, AgentToolExecution
    from test_resources import access_for

    client, db, owner, options, factory, calls = studio
    access = access_for(client, db)
    runtime = SimpleNamespace(access=access, factory=factory, request_id=uuid4())
    tools = collect(db, access)
    conversation = Conversation(account_id=owner, owner_id=owner, active_request_id=runtime.request_id)
    db.add(conversation)
    db.flush()
    execution = uuid4()
    db.add(AgentToolExecution(id=execution, conversation_id=conversation.id, request_id=runtime.request_id,
                              model_item_id=uuid4(), call_id="once", name="create_video"))
    db.commit()
    credits = tools["quote_video"].invoke(runtime, options)["credits"]
    args = dict(options, prompt="海面", confirmed_credits=credits)
    created = tools["create_video"].invoke(runtime, args, agent_tool_execution_id=execution)
    assert tools["create_video"].invoke(runtime, args, agent_tool_execution_id=execution) == created
    assert client.get("/video-studio/tasks").json()["tasks"] == [created]
    for _ in range(3):
        tasks.run(created["task_id"], factory)
    result = tools["video_status"].invoke(runtime, {"task_id": created["task_id"]})
    assert result["resource"] and result == client.get("/video-studio/tasks/" + created["task_id"]).json()
    assert len(calls) == 3
