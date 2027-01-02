import json
from base64 import b64encode
from types import SimpleNamespace
from uuid import UUID, uuid4

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from app.model_catalog.video import adapter_for, specifications
from app.models import UsageEvent, UserCreditAccount
from app.videos import tasks
from test_auth import register
from test_image_tasks import png
from test_model_connections import connection, model
from test_resources import resource_store, upload
from test_shared_providers import setup_site


def test_adapter_selection_requires_exact_supplier_and_model():
    mapping = SimpleNamespace(model="minimax-h3", technical_parameters={})
    connection = SimpleNamespace(base_url="https://newapi.dragon3api.com/v1")
    assert adapter_for(mapping, connection) == "dragonapi_minimax_h3"
    specs = specifications(mapping, adapter_for(mapping, connection))
    assert {s.size for s in specs} == {f"768p:{ratio}" for ratio in ("16:9", "9:16", "1:1", "4:3", "3:4", "21:9")}
    assert {s.seconds for s in specs} == set(range(4, 31))
    connection.base_url = "https://newapi.dragon3api.com.example/v1"
    assert adapter_for(mapping, connection) == "openai_videos"
    connection.base_url = "https://api.ai-pixel.online/v1"
    assert adapter_for(mapping, connection) == "openai_videos"
    mapping.model = "seedance2.5-A"
    assert adapter_for(mapping, connection) == "pixel_seedance_25"
    mapping.technical_parameters = {"video_protocol": "openai_videos"}
    assert adapter_for(mapping, connection) == "openai_videos"


def test_admin_video_catalog_and_invalid_adapter(studio):
    client, _, _, options, _, calls = studio
    data = client.get("/site/admin/model-connections/video-adapters").json()
    profiles = {item["id"]: item for item in data["adapters"]}
    assert profiles[data["default"]]["edit"]
    assert {"size": "768p:1:1", "seconds": 30, "first_frame": False, "reference_image": True} in (
        profiles["dragonapi_minimax_h3"]["specs"])
    path = "/site/admin/model-mappings"
    line = client.get(path).json()[0]
    result = client.post(path, json={"connection_id": line["connection_id"], "connection_version": line["connection_version"],
        "name": "unknown", "model": "alias", "model_id": options["model_id"], "supports_chat": False,
        "technical_parameters": {"video_protocol": "unknown"}})
    assert result.status_code == 422 and not calls


@pytest.fixture
def studio(accounts, monkeypatch, resource_store, request):
    client, db, identity = setup_site(accounts, monkeypatch)
    c = connection(client)
    protocol = getattr(request, "param", None)
    config = {"seconds": [4, 8]}
    if protocol:
        config["sizes"] = ["1280x720", "768p:16:9", "720x1280"]
    if protocol == "dragonapi_minimax_h3":
        config["sizes"].append("768p:9:16")
    created = client.post("/site/admin/unified-models", json={
        "name": "Video", "model_key": "my-video", "capabilities": ["video_generation", "video_edit"],
        "technical_parameters": {"video_config": config},
        "prices": {"video_generation": {"credits_per_unit": "1.25"}, "video_edit": {"credits_per_unit": "3"}}})
    assert created.status_code == 201, created.text
    identifier = created.json()["id"]
    saved = client.post(f"/site/admin/model-connections/{c['id']}/models", json={"connection_version": 1,
        "models": [{**model(c, enabled=True), "model_id": identifier, "supports_chat": False,
                    "technical_parameters": {"video_protocol": protocol}}]})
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
        m.setattr("app.files.business.deliver", lambda *_a, **_kw: 1 / 0)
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


@pytest.mark.parametrize("studio,size,fields", [
    ("dragonapi_minimax_h3", "768p:16:9", {"resolution": "768p", "aspect_ratio": "16:9"}),
    ("pixel_seedance_25", "1280x720", {"resolution": "720p", "ratio": "16:9"}),
], indirect=["studio"])
def test_json_video_mapping(studio, size, fields):
    client, db, owner, options, factory, calls = studio
    models = client.get("/video-studio/models").json()["models"]
    assert len(models) == 1 and models[0]["capability"] == "video_generation"
    dragon = size == "768p:16:9"
    assert models[0]["specs"] == [
        {"size": key, "seconds": seconds, "first_frame": False, "reference_image": dragon}
        for key in ([size, "768p:9:16"] if dragon else [size]) for seconds in ([4, 8] if dragon else [4])]
    options["size"] = size
    for invalid in ({"seconds": 12 if dragon else 8}, {"size": "1280x720" if dragon else "768p:16:9"},
                    {"first_frame": {"id": str(uuid4()), "version": 1, "revision": "sample"}}):
        assert client.post("/video-studio/quote", json={**options, **invalid}).status_code == 422
    credits = client.post("/video-studio/quote", json=options).json()["credits"]
    payload = dict(options, prompt="海浪", confirmed_credits=credits, request_id=str(uuid4()))
    created = client.post("/video-studio/tasks", json=payload).json()
    for _ in range(3):
        tasks.run(created["task_id"], factory)
    assert [r.method for r in calls] == ["POST", "GET", "GET"]
    assert calls[0].url.path == "/v1/videos" and calls[0].headers["content-type"] == "application/json"
    assert json.loads(calls[0].content) == dict(model="model-a", prompt="海浪", seconds=4, **fields)
    assert client.get("/video-studio/tasks/" + created["task_id"]).json()["status"] == "completed"


@pytest.mark.parametrize("studio", ["dragonapi_minimax_h3"], indirect=True)
def test_dragon_reference_image_and_portrait_pricing(studio):
    client, db, owner, options, factory, calls = studio
    image = png()
    file = upload(client, "reference.png", image)
    ref = {key: file[key] for key in ("id", "version", "revision")}
    options.update(size="768p:9:16", seconds=8, reference_image=ref)
    assert client.post("/video-studio/quote", json={**options, "first_frame": ref}).status_code == 422
    quote = client.post("/video-studio/quote", json=options)
    assert quote.status_code == 200 and float(quote.json()["credits"]) == 10
    payload = dict(options, prompt="参考图中的主体缓慢转身", request_id=str(uuid4()), confirmed_credits="10")
    created = client.post("/video-studio/tasks", json=payload)
    assert created.status_code == 202, created.text
    identifier = created.json()["task_id"]
    for _ in range(3):
        tasks.run(identifier, factory)
    body = json.loads(calls[0].content)
    assert body == {"model": "model-a", "prompt": payload["prompt"], "seconds": 8,
                    "resolution": "768p", "aspect_ratio": "9:16", "content": [
                        {"type": "image_url", "role": "reference_image",
                         "url": "data:image/png;base64," + b64encode(image).decode()}]}
    assert client.get(f"/video-studio/tasks/{identifier}").json()["payload"]["reference_image"] == ref
    assert list(db.scalars(select(UsageEvent.units))) == [8]


@pytest.mark.parametrize("studio", ["dragonapi_minimax_h3"], indirect=True)
def test_mixed_lines_select_by_requested_size_before_submission(studio):
    client, db, owner, options, factory, calls = studio
    path = "/site/admin/model-mappings"
    dragon = client.get(path).json()[0]
    assert dragon["technical_parameters"]["video_protocol"] == "dragonapi_minimax_h3"
    second = client.post(path, json={
        "connection_id": dragon["connection_id"], "connection_version": dragon["connection_version"],
        "name": "pixel", "model": "seedance2.5-A", "model_id": options["model_id"], "enabled": True,
        "supports_chat": False, "priority": -100, "technical_parameters": {"video_protocol": "pixel_seedance_25"}})
    assert second.status_code == 201, second.text
    assert set(client.get("/video-studio/models").json()["models"][0]["sizes"]) == {
        "1280x720", "768p:16:9", "768p:9:16"}
    result = client.post("/video-studio/tasks", json=dict(options, prompt="海浪", request_id=str(uuid4()),
                         confirmed_credits="5"))
    assert result.status_code == 202, result.text
    tasks.run(result.json()["task_id"], factory)
    assert len(calls) == 1 and json.loads(calls[0].content)["model"] == "seedance2.5-A"


@pytest.mark.parametrize("studio", ["pixel_seedance_25"], indirect=True)
def test_json_rejection_is_redacted_without_replay(studio, monkeypatch):
    client, db, owner, options, factory, calls = studio
    balance = db.get(UserCreditAccount, owner).balance
    def reject(req):
        calls.append(req)
        return httpx.Response(400, json={"error": {"message":
            "secret https://private.example 海浪 unsupported model resolution or aspect_ratio; 该模型只接受 JSON 请求体"}})
    monkeypatch.setattr(tasks, "client_for", lambda *_: httpx.Client(
        base_url="https://provider.example/v1/", transport=httpx.MockTransport(reject)))
    created = client.post("/video-studio/tasks", json=dict(options, prompt="海浪", request_id=str(uuid4()),
                          confirmed_credits="5")).json()
    for _ in range(2):
        tasks.run(created["task_id"], factory)
    result = client.get("/video-studio/tasks/" + created["task_id"]).json()
    assert result["status"] == "failed" and len(calls) == 1
    assert "分辨率" in result["summary"] and "JSON" in result["summary"]
    assert not any(s in result["summary"] for s in ("secret", "private", "海浪"))
    db.expire_all()
    assert db.get(UserCreditAccount, owner).balance == balance


def test_video_candidates_belong_to_original_work_version(studio):
    client, _, _, options, factory, calls = studio
    base = "/workbench/video/works"
    item = upload(client, "movie.mp4", b"source")
    source = {k: item[k] for k in ("id", "version", "revision")}
    state = {"prompt": "旋转", "assets": {"原片": {**source, "path": item["path"], "content_type": "video/mp4"}}}
    work = client.post(base, json={"state": state, "title": "样片"}).json()
    target = {k: work[k] for k in ("work_id", "version")}
    body = dict(model_id=options["model_id"], prompt="旋转", video=source, request_id=str(uuid4()),
                target=target, confirmed_credits="3")
    url = "/video-studio/tasks"
    task = client.post(url, json=body).json()
    assert task["work_id"] == target["work_id"] and task["work_version"] == 1
    path = f"{base}/{work['work_id']}"
    assert client.put(path, json={"title": "新版", "state": {"prompt": "停止"}, "version": 1}).is_success
    assert client.post(url, json=body).json()["task_id"] == task["task_id"]
    assert client.post(url, json=dict(body, request_id=str(uuid4()))).status_code == 409
    for _ in range(4):
        tasks.run(task["task_id"], factory)
    result, = client.get(url, params={"work_id": work["work_id"]}).json()["tasks"]
    assert result["status"] == "completed" and result["work_version"] == 1
    assert client.get(path).json()["state"]["prompt"] == "停止"
    assert client.get(url, params={"work_id": str(uuid4())}).json()["tasks"] == []
    file = result["resource"]
    assert file["revision"].startswith("wb:video:")
    assert client.get(file["download_url"]).content[4:8] == b"ftyp"
    export = file["download_url"].replace("/download", "/export")
    delivered = client.post(export).json()
    assert client.post(export).json()["id"] == delivered["id"]
    assert client.delete(path + "?version=2").is_success
    assert client.get(file["download_url"]).status_code == 404
    assert client.get(delivered["download_url"]).content[4:8] == b"ftyp"
    assert len(calls) == 3
