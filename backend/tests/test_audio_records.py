"""隔离验证用户、Agent 和 Worker 共用的音频记录。"""
import io
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from app.audio import tasks
from app.files.quotas import inventory
from app.infra import storage
from app.integrations.business_tools import collect
from app.model_catalog.removal_blockers import mapping_removal_blockers
from app.models import AgentToolExecution, AudioTask, Conversation, CreditLedgerEntry, ModelConnection, User, UserCreditAccount
from app.operations.migrate_storage import manifest
from test_audio_catalog import audio
from test_auth import accounts, register
from test_auth_postgres import auth_postgres
from test_resources import access_for, resource_store, upload


def test_transcription(studio, monkeypatch, accounts):
    import httpx
    from unittest.mock import Mock
    from app.audio import transcription as asr
    from app.models import SiteModelProvider, CatalogModel, UsageEvent
    from app.tasks import process_audio_task
    from test_audio_catalog import rate

    s = studio
    limit = 2 * 1024**3
    model = s.db.get(CatalogModel, UUID(s.model))
    s.db.scalar(select(SiteModelProvider).where(SiteModelProvider.model_id == model.id)).model = "fun-asr"
    model.prices = {**model.prices, asr.ASR: rate(("input:ms", 1000, "0.01"))}
    from app.files import quotas
    settings = quotas.settings(s.db)
    settings.free_storage_bytes = limit
    s.db.add(settings)
    s.db.commit()
    store = Mock(spec=asr.OssStorage)
    store.begin.return_value = "parts"
    store.head.return_value = {"Content-Length": limit, "ETag": "etag"}
    store.read_url.return_value = "https://test.oss-cn-beijing.aliyuncs.com/audio?Signature=private"
    monkeypatch.setattr(asr.operations, "storage", lambda db: store)
    monkeypatch.setattr(process_audio_task, "apply_async", Mock())
    assert s.client.get("/audio/transcription").json()["model_id"] == s.model
    payload = dict(request_id=str(uuid4()), filename="访谈.wav", source="audio_transcription", size_bytes=limit)
    assert s.client.post("/file-uploads", json={**payload, "size_bytes": limit+1}).status_code == 413
    response = s.client.post("/file-uploads", json=payload)
    assert response.is_success, response.text
    root = "/file-uploads/" + payload["request_id"]
    source = s.client.post(root + "/complete").json()
    args = dict(operation="generate", capability=asr.ASR, model_id=s.model, **source,
                parameters={"diarization_enabled": True})
    queued = s.submit("asr", **args)
    assert s.submit("asr", **args) == queued
    assert inventory(s.db, s.uid)["used_bytes"] == limit
    assert not store.copy.called and not store.delete.called
    transport = Mock()
    def response(data):
        return httpx.Response(200, json=data, request=httpx.Request("GET", "https://example.org"))
    transport.post.return_value = response({"output": {"task_id": "remote"}})
    transport.get.side_effect = [response({"output": {"task_id": "remote", "task_status": "RUNNING"}}),
        httpx.ReadTimeout("查单中断"),
        response({"output": {"task_id": "remote", "task_status": "SUCCEEDED", "results": [
            {"transcription_url": "https://test.aliyuncs.com/text"}]}, "usage": {"duration": 12}})]
    from contextlib import nullcontext
    transport.stream.return_value = nullcontext(response({"transcripts": [{"sentences": [
        {"text": "你好", "begin_time": 500, "end_time": 1500, "speaker_id": 0}]}]}))
    transport.URL = httpx.URL
    monkeypatch.setattr(asr, "httpx", transport)
    for state in ("checking", "checking", "uncertain"):
        result = s.run(queued)
        assert result["status"] == state, result
    retried = s.client.post("/audio/tasks/control", json={"task_id": queued["task_id"], "action": "retry"})
    assert retried.json()["task_id"] == queued["task_id"]
    result = s.run(queued)
    assert result["status"] == "completed"
    assert transport.post.call_count == 1
    assert transport.post.call_args.kwargs["json"]["input"] == {"file_urls": [store.read_url.return_value]}
    assert "private" not in str(s.db.get(AudioTask, UUID(result["task_id"])).receipt)
    assert s.db.scalar(select(UsageEvent)).units == 12000
    work = s.client.get(result["view_url"]).json()
    assert work["segments"]["transcript"]["lines"][0]["text"] == "你好"
    rename = dict(work_id=work["work_id"], version=work["version"], speaker=0, name="小满")
    other = accounts[0][1]
    register(other, "other@example.com")
    assert other.put("/audio/transcription/speaker", json=rename).status_code == 404
    assert s.client.put("/audio/transcription/speaker", json=rename).is_success
    assert s.client.put("/audio/transcription/speaker", json=rename).status_code == 409
    assert s.client.get(result["view_url"]).json()["segments"]["transcript"]["names"] == {"0": "小满"}


@pytest.fixture
def studio(audio, resource_store, monkeypatch):
    client, db, uid, model = audio
    objects, _ = resource_store
    queue = []
    monkeypatch.setattr(tasks, "dispatch", queue.append)
    monkeypatch.setattr(storage, "upload_fileobj", lambda stream, key, mime: objects.update({key: stream.read()}))
    monkeypatch.setattr(storage, "download_fileobj", lambda key: io.BytesIO(objects[key]))
    factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False)

    def submit(key, **kwargs):
        res = client.post("/audio/tasks", json=kwargs, headers={"Idempotency-Key": key})
        assert res.status_code == 202, res.text
        return res.json()

    def run(row):
        db.commit()
        tasks.run(row["task_id"], factory)
        db.expire_all()
        return client.get("/audio/tasks/" + row["task_id"]).json()

    return SimpleNamespace(client=client, db=db, uid=uid, model=str(model), factory=factory, queue=queue,
                           submit=submit, run=run, objects=objects)


def test_independent_material_and_handoff(studio, accounts):
    s = studio
    other = accounts[0][1]
    register(other, "other@example.com")
    raw = b"audio-source"
    resource = upload(s.client, "sample.mp3", raw)
    args = dict(operation="import", resource_id=resource["id"], text="原稿")
    queued = s.submit("import", **args)
    assert s.submit("import", **args)["task_id"] == queued["task_id"] and len(s.queue) == 1
    assert other.post("/audio/tasks", json=args, headers={"Idempotency-Key": "copy"}).status_code == 404
    result = s.run(queued)
    assert result["status"] == "completed", result
    path = result["view_url"]
    for url in (path, "/audio/tasks/" + result["task_id"], result["download_url"]):
        assert other.get(url).status_code == 404
    assert other.get("/audio/works").json()["items"] == []
    used = lambda: inventory(s.db, s.uid)["used_bytes"]
    assert used() == len(raw) * 2
    material_key = s.db.get(AudioTask, UUID(result["task_id"])).object_key
    assert manifest(s.db)[material_key]["size_bytes"] == len(raw)
    replacement = s.client.post("/resources", files={"file": ("sample.mp3", b"changed")},
                                data={"conflict": "replace", "revision": resource["revision"]})
    assert replacement.status_code == 201, replacement.text
    assert s.client.get(result["download_url"]).content == raw
    assert s.client.delete("/resources/" + replacement.json()["id"]).is_success
    assert used() == len(raw)
    assert s.client.get(result["download_url"], headers={"Range": "bytes=0-2"}).content == raw[:3]
    access = access_for(s.client, s.db)
    tools = collect(s.db, access)
    runtime = SimpleNamespace(access=access, factory=s.factory, request_id=uuid4())
    work = tools["inspect_audio"].invoke(runtime, {"work_id": result["work_id"]})
    assert work["segments"]["1"]["candidate_id"] == result["task_id"]
    conversation = Conversation(owner_id=s.uid, account_id=s.uid)
    s.db.add(conversation)
    s.db.flush()
    execution = AgentToolExecution(id=uuid4(), conversation_id=conversation.id, request_id=runtime.request_id,
                                   model_item_id=uuid4(), call_id="1", name="submit_audio")
    s.db.add(execution)
    s.db.commit()
    save = tools["submit_audio"].invoke(runtime, dict(operation="save", work_id=work["work_id"],
        version=work["version"], candidate_id=result["task_id"]), agent_tool_execution_id=execution.id)
    assert save["request"]["conversation_id"] == str(conversation.id)
    exported = s.run(save)
    assert exported["status"] == "completed", exported
    assert used() == len(raw) * 2
    assert s.client.delete(path, params={"version": work["version"]}).is_success
    assert used() == len(raw)
    assert s.client.get(result["download_url"]).status_code == 404
    assert material_key not in manifest(s.db) and material_key not in s.objects
    assert s.client.get(exported["resource"]["download_url"]).content == raw
    assert s.client.post("/audio/tasks", json=args, headers={"Idempotency-Key": "import"}).status_code == 409


class Provider:
    calls = 0
    lookups = 0
    usage = {"input:tokens": 1000}

    def validate(self, route, request):
        return self.usage

    def generate(self, route, task_id, request, references):
        self.calls += 1
        raise TimeoutError()

    def lookup(self, route, task_id):
        self.lookups += 1
        return "receipt", self.usage

    def fetch(self, route, result_id):
        assert result_id == "receipt"
        return b"output", "audio/mpeg"


def test_dialogue_wav():
    import wave
    from app.audio.dialogue import repair_wav

    stream = io.BytesIO()
    with wave.open(stream, "wb") as output:
        output.setparams((2, 2, 24000, 0, "NONE", ""))
        output.writeframes(b"\x01\x00\x02\x00" * 24000)
    good = stream.getvalue()
    raw = good[:4] + b"\xbf\xff\xff\x7f" + good[8:40] + b"\x9b\xff\xff\x7f" + good[44:]
    assert repair_wav(good) == repair_wav(raw) == good
    with pytest.raises(ValueError):
        repair_wav(raw[:-1])


def test_dialogue_timeout(studio, monkeypatch):
    import httpx
    from app.audio import dialogue
    from app.models import SiteModelProvider

    s = studio
    mapping = s.db.scalar(select(SiteModelProvider).where(SiteModelProvider.model_id == UUID(s.model)))
    mapping.model = dialogue.MODEL
    s.db.commit()
    work = s.client.put("/audio/script", json={"lines": [
        {"segment": "a", "role": "甲", "text": "你好"}, {"segment": "b", "role": "乙", "text": "请进"}]}).json()
    calls = []

    def timeout(*args, **kwargs):
        calls.append(kwargs["timeout"])
        raise httpx.ReadTimeout("timeout")

    monkeypatch.setattr(httpx, "post", timeout)
    balance = s.db.get(UserCreditAccount, s.uid).balance
    args = dict(operation="generate", model_id=s.model, capability="speech_synthesis", segment="a",
                text="你好\n请进", work_id=work["work_id"], version=work["version"], whole_script=True)
    first = s.submit("first", **args)
    result = s.run(first)
    assert result["status"] == "uncertain" and result["error"] == dialogue.NO_RESULT
    assert s.db.get(AudioTask, UUID(first["task_id"])).receipt["timeout"] == 300
    assert s.db.get(UserCreditAccount, s.uid).balance == balance
    assert s.client.post("/audio/tasks/control", json={"task_id": first["task_id"], "action": "retry"}).status_code == 409
    assert s.submit("first", **args)["task_id"] == first["task_id"]
    legacy = s.submit("second", **args)
    old = s.db.get(AudioTask, UUID(legacy["task_id"]))
    old.status = "uncertain"
    s.db.commit()
    tasks.recover(s.factory)
    tasks.recover(s.factory)
    s.db.expire_all()
    assert old.receipt["reservation_released"]
    assert calls == [300] and s.db.get(UserCreditAccount, s.uid).balance == balance


def test_dialogue(studio, monkeypatch):
    from unittest.mock import Mock
    import httpx
    from app.audio import dialogue, speech
    from app.models import SiteModelProvider, AudioVoice

    s = studio
    mapping = s.db.scalar(select(SiteModelProvider).where(SiteModelProvider.model_id == UUID(s.model)))
    mapping.model = dialogue.MODEL
    s.db.commit()
    library = s.client.get("/audio/voices").json()
    assert library["dialogues"][0]["id"] == s.model and not library["models"]
    lines = [{"segment": str(i), "role": name, "text": word} for i, (name, word) in
             enumerate([("甲", "你好"), ("乙", "请进"), ("甲", "多谢")])]
    work = s.client.put("/audio/script", json={"lines": lines}).json()
    args = dict(operation="generate", model_id=s.model, capability="speech_synthesis", segment="0",
                text="你好\n请进\n多谢", work_id=work["work_id"], version=work["version"], whole_script=True)
    post = Mock(return_value=httpx.Response(200, json={"output": {"audio": {"url": "https://test.aliyuncs.com/a"}},
                                                       "usage": {"input_tokens": 100, "output_tokens": 300}}))
    monkeypatch.setattr(speech, "post", post)
    monkeypatch.setattr(speech.adapter, "fetch", lambda *a: (b"wav", "audio/wav"))
    first = s.submit("auto", **args)
    assert s.submit("auto", **args)["task_id"] == first["task_id"]
    result = s.run(first)
    assert result["status"] == "completed"
    assert s.client.get(result["download_url"]).headers["content-disposition"].endswith(".wav")
    body = post.call_args.args[-1]["input"]
    assert "references" not in body and body["text_prompt"].index("请进") < body["text_prompt"].index("多谢")
    assert s.client.get("/audio/works").json()["items"][0]["has_recording"]
    updated = s.client.get(first["view_url"]).json()
    assert updated["segments"] == work["segments"]
    lines[1]["voice_id"] = "fixed"
    saved = s.client.put("/audio/script", json=dict(work_id=work["work_id"], version=updated["version"],
                                                   lines=lines)).json()
    args["version"] = saved["version"]
    denied = s.client.post("/audio/tasks", json=args, headers={"Idempotency-Key": "unknown"})
    assert denied.status_code == 404
    fixed = tasks.business.put(s.db, s.uid, "audio", b"sample", "audio/wav")
    s.db.add(AudioVoice(account_id=s.uid, voice_key="fixed", name="样音", kind="clone",
                        settings={"authorized_at": "2026"}, object_key=fixed.object_key,
                        content_type="audio/wav", size_bytes=6))
    s.db.commit()
    second = s.submit("mixed", **args)
    assert s.run(second)["status"] == "completed"
    assert post.call_count == 2
    body = post.call_args.args[-1]["input"]
    assert body["references"] == [{"audio": "data:audio/wav;base64,c2FtcGxl"}]
    assert '"乙": "@voice1"' in body["text_prompt"]
    assert "base64" not in str(second)
    latest = s.client.get(first["view_url"]).json()
    saved = s.run(s.submit("save-wav", operation="save", work_id=first["work_id"],
                           version=latest["version"], candidate_id=first["task_id"]))
    download = s.client.get(saved["resource"]["download_url"])
    assert saved["resource"]["path"].endswith(".wav")
    assert download.content == b"wav" and download.headers["content-disposition"].endswith(".wav")


def test_whole_narration_preserves_script(studio, monkeypatch):
    s = studio
    adapter = Provider()
    adapter.generate = lambda *args: ("receipt", adapter.usage)
    monkeypatch.setitem(tasks.adapters, ("bailian_audio", "speech_synthesis"), adapter)
    work = s.client.put("/audio/script", json={"lines": [
        {"segment": "a", "text": "第一段"}, {"segment": "b", "text": "第二段"}]}).json()
    row = s.submit("whole", operation="generate", model_id=s.model, capability="speech_synthesis",
                   text="第一段\n第二段", work_id=work["work_id"], version=work["version"],
                   segment="a", whole_script=True)
    assert s.run(row)["status"] == "completed"
    updated = s.client.get(row["view_url"]).json()
    assert updated["segments"] == work["segments"]
    assert s.client.put("/audio/segments", json=dict(work_id=work["work_id"], version=updated["version"],
                        segment="a", text="第一段", candidate_id=row["task_id"])).status_code == 422


def test_recovery_and_version_guard(studio, monkeypatch):
    s = studio
    adapter = Provider()
    monkeypatch.setitem(tasks.adapters, ("bailian_audio", "speech_synthesis"), adapter)
    args = dict(operation="generate", model_id=s.model, capability="speech_synthesis", text="旧稿", replace=True,
                parameters={"voice_id": "preset", "rate": 1.2})
    balance = s.db.get(UserCreditAccount, s.uid).balance
    row = s.submit("1", **args)
    binding = s.db.get(AudioTask, UUID(row["task_id"])).receipt["binding"]
    mapping = UUID(binding["mapping_id"])
    assert mapping_removal_blockers(s.db, mapping)
    assert s.submit("1", **args)["task_id"] == row["task_id"]
    assert s.run(row)["status"] == "uncertain"
    assert s.run(row)["status"] == "uncertain"
    pending = s.client.get(row["view_url"]).json()
    line = pending["segments"]["1"]
    assert (line["text"], line["voice_id"], line["model_id"], line["rate"]) == ("旧稿", "preset", str(s.model), 1.2)
    edit = dict(work_id=row["work_id"], segment="1", version=pending["version"], text="用户新稿")
    assert s.client.put("/audio/segments", json=edit).is_success
    assert s.client.put("/audio/segments", json=edit).status_code == 409
    retry = dict(task_id=row["task_id"], action="retry")
    connection = s.db.get(ModelConnection, UUID(binding["connection_id"]))
    original = connection.base_url
    connection.base_url = "https://other.example.com"
    connection.version += 1
    s.db.commit()
    assert s.client.post("/audio/tasks/control", json=retry).is_success
    assert s.run(row)["status"] == "uncertain" and adapter.lookups == 0
    connection.base_url = original
    connection.timeout_seconds += 1
    connection.version += 1
    s.db.commit()
    assert s.client.post("/audio/tasks/control", json=retry).json()["status"] == "checking"
    with monkeypatch.context() as patch:
        patch.setattr(storage, "upload_fileobj", lambda *_: (_ for _ in ()).throw(OSError()))
        assert s.run(row)["status"] == "save_failed"
    connection.timeout_seconds += 1
    connection.version += 1
    s.db.commit()
    assert s.client.post("/audio/tasks/control", json=retry).json()["status"] == "saving"
    assert s.run(row)["status"] == "completed"
    assert s.run(row)["status"] == "completed"
    work = s.client.get(row["view_url"]).json()
    assert work["segments"]["1"]["text"] == "用户新稿"
    assert work["segments"]["1"]["candidate_id"] is None
    edit.update(version=work["version"], candidate_id=row["task_id"])
    adopted = s.client.put("/audio/segments", json=edit).json()["segments"]["1"]
    assert adopted["candidate_id"] == row["task_id"] and adopted["history"][0]["candidate_id"] is None
    cancelled = s.submit("2", **args)
    assert s.client.post("/audio/tasks/control", json=dict(task_id=cancelled["task_id"], action="cancel")).is_success
    assert s.run(cancelled)["status"] == "cancelled"
    assert not mapping_removal_blockers(s.db, mapping)
    assert adapter.calls == adapter.lookups == 1
    assert float(balance - s.db.get(UserCreditAccount, s.uid).balance) == 1.5
    assert len(s.db.scalars(select(CreditLedgerEntry).where(CreditLedgerEntry.kind == "usage_settlement")).all()) == 1


def test_new_candidate_invalidates_delete_without_revising_segment(studio):
    s = studio
    draft = s.submit("draft", operation="draft", text="现稿")
    path = draft["view_url"]
    before = s.client.get(path).json()
    resource = upload(s.client, "candidate.mp3", b"candidate")
    result = s.run(s.submit("import", operation="import", resource_id=resource["id"],
                            work_id=draft["work_id"], version=before["version"]))
    assert result["status"] == "completed"
    assert s.client.delete(path, params={"version": before["version"]}).status_code == 409
    assert s.client.get(path).json()["segments"] == before["segments"]
    assert s.client.get(result["download_url"]).content == b"candidate"


def test_reference_budget_before_reservation(studio, monkeypatch):
    s = studio
    monkeypatch.setitem(tasks.adapters, ("bailian_audio", "speech_synthesis"), Provider())
    resource = upload(s.client, "reference.mp3", b"123456")
    row = s.run(s.submit("import", operation="import", resource_id=resource["id"]))
    work = s.client.get(row["view_url"]).json()
    monkeypatch.setattr(tasks.workspace, "MAX_BYTES", 10)
    balance = s.db.get(UserCreditAccount, s.uid).balance
    response = s.client.post("/audio/tasks", headers={"Idempotency-Key": "large"}, json=dict(
        operation="generate", work_id=row["work_id"], version=work["version"], model_id=s.model,
        capability="speech_synthesis", references=[row["task_id"]] * 2))
    assert response.status_code == 422 and "总大小" in response.text
    s.db.expire_all()
    assert s.db.get(UserCreditAccount, s.uid).balance == balance and len(s.queue) == 1


@pytest.mark.parametrize("changed", [False, True])
def test_export_after_worker_loss(studio, monkeypatch, changed):
    s = studio
    resource = upload(s.client, "sample.mp3", b"sound")
    row = s.run(s.submit("import", operation="import", resource_id=resource["id"]))
    work = s.client.get(row["view_url"]).json()
    export = s.submit("export", operation="save", work_id=row["work_id"],
                      version=work["version"], candidate_id=row["task_id"])
    from app.files import shared
    store = shared.backend(s.db)
    writes = []

    def interrupted_put(key, stream, content_type, *, create):
        assert create and key not in store.objects
        writes.append(key)
        store.objects[key] = stream.read()
        raise SystemExit()

    monkeypatch.setattr(store, "conditional_create", True, raising=False)
    monkeypatch.setattr(store, "put", interrupted_put)
    with pytest.raises(SystemExit):
        s.run(export)
    key, = writes
    if changed:
        store.objects[key] = b"other"
    result = s.run(export)
    if changed:
        assert result["status"] == "save_failed" and store.objects[key] == b"other"
    else:
        assert result["status"] == "completed"
        assert s.client.get(result["resource"]["download_url"]).content == b"sound"
        assert inventory(s.db, s.uid)["used_bytes"] == 15


def test_retry_rejected_generation(studio, monkeypatch):
    s = studio
    adapter = Provider()
    monkeypatch.setitem(tasks.adapters, ("bailian_audio", "speech_synthesis"), adapter)

    def generate(*args):
        adapter.calls += 1
        if adapter.calls == 1:
            raise tasks.Rejected()
        return "receipt", adapter.usage

    adapter.generate = generate
    balance = s.db.get(UserCreditAccount, s.uid).balance
    row = s.submit("rejected", operation="generate", model_id=s.model, capability="speech_synthesis",
                   text="首次配音", replace=True, parameters={"voice_id": "preset"})
    assert s.run(row)["status"] == "failed"
    assert s.db.get(UserCreditAccount, s.uid).balance == balance
    action = {"task_id": row["task_id"], "action": "retry"}
    retry = s.client.post("/audio/tasks/control", json=action).json()
    assert retry["work_id"] == row["work_id"] and retry["request"]["retry_of"] == row["task_id"]
    assert s.client.post("/audio/tasks/control", json=action).json()["task_id"] == retry["task_id"]
    result = s.run(retry)
    assert result["status"] == "completed" and adapter.calls == 2 and adapter.lookups == 0
    line = s.client.get(result["view_url"]).json()["segments"]["1"]
    assert line["candidate_id"] == retry["task_id"] and line["voice_id"] == "preset"
    assert s.client.get(result["download_url"]).content == b"output"
    assert float(balance - s.db.get(UserCreditAccount, s.uid).balance) == 1.5


def test_draft_and_capacity_recovery(studio, monkeypatch):
    s = studio
    draft = s.submit("draft", operation="draft", title="第一章", text="旁白")
    work = s.client.get(draft["view_url"]).json()
    assert work["segments"]["1"]["text"] == "旁白" and not s.queue
    source = upload(s.client, "voice.mp3", b"original")
    row = s.submit("take", operation="import", work_id=draft["work_id"], version=work["version"],
                   resource_id=source["id"], replace=True, text="新版")
    from app.files import quotas
    with monkeypatch.context() as patch:
        patch.setattr(quotas, "storage_limit", lambda *_: 8)
        failed = s.run(row)
        assert failed["status"] == "save_failed" and failed["error"] == "存储空间不足"
        assert inventory(s.db, s.uid)["used_bytes"] == 8
    assert s.client.post("/audio/tasks/control", json={"task_id": row["task_id"], "action": "retry"}).is_success
    assert s.run(row)["status"] == "completed"
    segment = s.client.get(draft["view_url"]).json()["segments"]["1"]
    assert segment["text"] == "新版" and segment["history"][0]["text"] == "旁白"


def test_concurrent_admission(auth_postgres, resource_store, monkeypatch):
    factory = sessionmaker(bind=auth_postgres, expire_on_commit=False)
    queued = []
    monkeypatch.setattr(tasks, "dispatch", queued.append)
    with factory() as db:
        user = User(email=f"{uuid4()}@example.com", name="测试", password_hash=None)
        db.add(user)
        db.flush()
        access = tasks.Access(user.id, "")
        resource = tasks.workspace.stage_generated_file(db, access, "source.mp3", b"audio", "audio/mpeg", uploaded=[])
        db.commit()
    payload = tasks.Submit(operation="import", resource_id=resource["id"])
    barrier = Barrier(2)

    def submit(_):
        with factory() as db:
            barrier.wait(timeout=5)
            return tasks.submit(db, access, payload, "user:concurrent")

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.map(submit, range(2))
    assert first["task_id"] == second["task_id"] and len(queued) == 1
    tasks.recover(factory)
    assert queued.count(UUID(first["task_id"])) == 2
    with factory() as db:
        row = db.get(AudioTask, UUID(first["task_id"]))
        assert row.account_id == user.id
