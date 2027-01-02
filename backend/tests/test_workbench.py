"""在隔离数据库验证工作台保存、引用、工具与版本竞争。"""
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.identity.auth import Access
from app.models import AgentToolExecution, ChatMessage, Conversation, User, WorkbenchWork
from app.workbench import contracts, works
from app.workbench.registry import editors
from test_auth import register
from test_auth_postgres import auth_postgres
from test_resources import access_for, resource_store, upload


@pytest.mark.parametrize("kind", ["image", "video"])
def test_save_reopen_isolation_and_deleted_source(accounts, resource_store, kind):
    (owner, other, _), db = accounts
    register(owner)
    register(other, "other@example.com")
    access = access_for(owner, db)
    item = upload(owner, "frame.png", b"source")
    ref = {k: item[k] for k in ("id", "version", "revision")}
    state = {"prompt": "原稿"}
    if kind == "image":
        state["refs"] = [{**ref, "name": item["path"]}]
        selection = {"reference_id": item["id"]}
    else:
        state["assets"] = {"首帧": {**ref, "path": item["path"], "content_type": "image/png"}}
        selection = {"role": "首帧"}
    base = f"/workbench/{kind}/works"
    payload = {"title": "我的作品", "state": state}
    assert other.post(base, json=payload).status_code == 404
    response = owner.post(base, json=payload)
    assert response.status_code == 201, response.text
    saved = response.json()
    url = f"{base}/{saved['work_id']}"
    assert owner.get(url).json() == saved
    assert other.get(url).status_code == 404
    assert other.get(base).json()["items"] == []
    assert owner.get(base, params={"q": "我的"}).json()["items"][0]["work_id"] == saved["work_id"]
    assert owner.get(base, params={"q": "%"}).json()["items"] == []
    assert other.get(base, params={"q": "我的"}).json()["items"] == []
    assert owner.get(url.replace(kind, "image" if kind == "video" else "video")).status_code == 404
    target = dict(kind=kind, work_id=saved["work_id"], version=1, selection=selection)
    assert contracts.resolve(db, access, target) == target
    assert contracts.resolve(db, access, {**target, "selection": {"other": 1}}, optional=True) is None
    changed = dict(payload, version=1, title="第二版")
    assert owner.put(url, json=changed).json()["version"] == 2
    assert owner.put(url, json=changed).status_code == 409
    assert contracts.resolve(db, access, target, optional=True) is None
    objects, _ = resource_store
    objects[next(iter(objects))] = b"change"
    assert owner.post(base, json=payload).status_code == 409
    assert contracts.resolve(db, access, {**target, "version": 2}, optional=True) is None
    assert owner.get(url).json()["state"]["prompt"] == "原稿"
    assert owner.delete(url + "?version=1").status_code == 409
    assert owner.delete(url + "?version=2").is_success
    assert owner.get(url).status_code == 404
    assert len(objects) == 1


def invocation(db, access, reference):
    runtime = SimpleNamespace(request_id=uuid4(), message_id=uuid4())
    conversation = Conversation(owner_id=access.user_id, account_id=access.user_id, active_request_id=runtime.request_id)
    db.add(conversation)
    db.flush()
    execution = AgentToolExecution(id=uuid4(), conversation_id=conversation.id, request_id=runtime.request_id,
        model_item_id=uuid4(), call_id="work", name="edit")
    db.add_all([execution, ChatMessage(conversation_id=conversation.id, sequence=0, role="user", work_reference=reference),
        ChatMessage(id=runtime.message_id, conversation_id=conversation.id, sequence=1, role="assistant", request_id=runtime.request_id)])
    db.commit()
    return {"runtime": runtime, "agent_tool_execution_id": execution.id}


@pytest.mark.parametrize("kind", ["image", "video"])
def test_agent_targets_only_bound_snapshot(accounts, kind):
    (client, _, _), db = accounts
    register(client)
    access = access_for(client, db)
    base = f"/workbench/{kind}/works"
    a, b = [client.post(base, json={"title": title, "state": {"prompt": title}}).json() for title in ("甲", "乙")]
    context = invocation(db, access, dict(kind=kind, work_id=a["work_id"], version=1))
    adapter = editors()[kind]
    result = adapter.edit_prompt(db, access, works.Prompt(text="新稿"), **context)
    assert result["work_change"] == dict(kind=kind, work_id=a["work_id"], version=2, previous_version=1)
    with pytest.raises(HTTPException) as late:
        adapter.edit_prompt(db, access, works.Prompt(text="迟到"), **context)
    assert late.value.status_code == 409
    assert client.get(f"{base}/{a['work_id']}").json()["state"]["prompt"] == "新稿"
    assert client.get(f"{base}/{b['work_id']}").json() == b


@pytest.mark.parametrize("kind", ["image", "video"])
def test_agent_updates_referenced_creation_draft(accounts, kind):
    (client, _, _), db = accounts
    register(client)
    access = access_for(client, db)
    reference = dict(kind=f"{kind}_creation", draft_id=str(uuid4()), version=1)
    context = invocation(db, access, reference)
    adapter = editors()[kind]
    result = adapter.edit_creation_prompt(db, access, works.Prompt(text="直接改好的草稿"),
                                         **context)
    assert result["draft_change"] == dict(kind=kind, draft_id=reference["draft_id"], version=1,
                                          text="直接改好的草稿")
    assert contracts.event_fields(f"edit_{kind}_creation_prompt", result)["draft_change"] == result["draft_change"]


@pytest.mark.parametrize("kind", ["image", "video", "audio"])
def test_suggestion_is_not_an_edit(accounts, kind):
    (client, _, _), db = accounts
    register(client)
    access = access_for(client, db)
    ref = dict(kind=f"{kind}_creation", draft_id=str(uuid4()), version=4)
    if kind == "audio":
        ref["mode"] = "声音设计"
    context = invocation(db, access, ref)
    result = contracts.propose(db, access, contracts.Suggestion(text="建议"), **context)
    assert result["draft_suggestion"] == dict(kind=kind, draft_id=ref["draft_id"], version=4, text="建议")
    assert not contracts.event_fields("untrusted", result)
    assert db.query(WorkbenchWork).count() == 0
    from app.audio import tasks, tools
    with pytest.raises(HTTPException) as rejected:
        tools.change(db, access, tasks.Control(task_id=uuid4(), action="retry"), **context)
    assert rejected.value.status_code == 409
    with pytest.raises(HTTPException):
        contracts.generation_target(db, access, context["runtime"], context["agent_tool_execution_id"], kind)


def test_concurrent_work_update(auth_postgres):
    with Session(auth_postgres) as db:
        user = User(email=f"{uuid4()}@example.com", name="并发用户", password_hash=None)
        db.add(user)
        db.flush()
        access = Access(user.id, "")
        payload = works.Save(title="原稿", state={"prompt": "原稿"})
        identifier = UUID(works.save(db, access, "video", payload, payload.state)["work_id"])
    barrier = Barrier(2)

    def submit(text):
        with Session(auth_postgres) as db:
            barrier.wait(timeout=5)
            try:
                result = works.save(db, access, "video", works.Save(title=text, version=1, state={"prompt": text}),
                                    {"prompt": text}, identifier)
                return result["version"]
            except HTTPException as exc:
                return exc.status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(submit, ["甲", "乙"])) == [2, 409]


def test_video_uses_disk_cache_and_meters_only_once(accounts, resource_store, monkeypatch):
    import io
    from pathlib import Path
    from app.files import business, cache, quotas

    (client, _, _), db = accounts
    register(client)
    access = access_for(client, db)
    data = b"video" * 500000
    item = upload(client, "movie.mp4", data)
    row, version = business.resource_version(db, access, item)
    sizes = []

    class Source(io.BytesIO):
        def read(self, size=-1):
            assert 0 < size <= 1024 * 1024
            sizes.append(size)
            return super().read(size)

    monkeypatch.setattr(cache, "download_range_fileobj", lambda *_: Source(data))
    monkeypatch.setattr(Path, "read_bytes", lambda *_: pytest.fail("视频缓存不能整文件载入"))
    for _ in range(2):
        with cache.read_stream(db, access, row, version, revision=item["revision"]) as stream:
            assert stream.fileno() >= 0 and stream.read(5) == b"video"
    assert sum(sizes) == len(data)
    assert quotas.workspace_read(db, access.user_id)["download_usage"]["model_read"] == len(data)


def test_video_result_memory_is_bounded():
    import tracemalloc
    import httpx
    from app.videos.openai import content

    class Video(httpx.SyncByteStream):
        def __iter__(self):
            yield b"0000ftyp" + b"0" * 8
            for _ in range(512):
                yield b"x" * 65536

    transport = httpx.MockTransport(lambda request: httpx.Response(200, stream=Video()))
    with httpx.Client(base_url="https://synthetic.invalid", transport=transport) as client:
        tracemalloc.start()
        try:
            stream, size, digest = content(client, "video")
            with stream:
                assert size == 32 * 1024**2 + 16 and len(digest) == 64
                assert stream.read(8) == b"0000ftyp"
                assert tracemalloc.get_traced_memory()[1] < 4 * 1024**2
        finally:
            tracemalloc.stop()


def test_register_other_workbench(monkeypatch):
    from app.workbench.registry import adapters

    def resolve(db, access, value):
        if access != "owner":
            raise HTTPException(403, "不可访问")
        return contracts.Reference.model_validate(value).model_dump(mode="json")

    adapter = contracts.Collaboration("example", resolve, ("revise",), ("render",))
    monkeypatch.setitem(adapters(), adapter.kind, adapter)
    ref = dict(kind="example", work_id=str(uuid4()), version=3, selection={"page": 2})
    assert contracts.resolve(None, "owner", ref) == ref
    assert contracts.resolve(None, "reader", ref, optional=True) is None
    assert contracts.event_fields("revise", {"work_change": ref}) == {"work_change": ref}
    task = dict(work_id=ref["work_id"], task_id=str(uuid4()), work_version=3)
    assert contracts.event_fields("render", task)["work_candidate"] == dict(
        kind="example", work_id=ref["work_id"], version=3, task_id=task["task_id"])
