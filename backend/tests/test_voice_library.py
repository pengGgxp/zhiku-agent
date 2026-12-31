"""隔离验证声音资产、供应商回执和复用。"""
import base64
import logging
from uuid import UUID

import httpx
import pytest
from sqlalchemy import select

from app.audio import speech
from app.audio.errors import Expired
from app.files.quotas import inventory
from app.models import AudioTask, CatalogModel, CreditLedgerEntry, SiteModelProvider
from app.operations.migrate_storage import manifest
from test_audio_catalog import audio, rate
from test_audio_records import studio
from test_auth import accounts, register
from test_resources import resource_store, upload


@pytest.fixture
def library(studio, monkeypatch):
    s = studio
    model = s.db.get(CatalogModel, UUID(s.model))
    model.capabilities = [*model.capabilities, speech.CLONE]
    model.prices = {**model.prices, speech.CLONE: rate(("created:voices", 1, "1"))}
    s.line = s.db.scalar(select(SiteModelProvider).where(SiteModelProvider.model_id == model.id))
    s.line.model = "qwen-audio-3.1-tts-flash"
    s.line.capabilities = model.capabilities
    s.db.commit()
    s.calls = []
    s.failure = None

    s.result_url = "https://result.aliyuncs.com/file.wav"

    def post(route, path, payload):
        s.calls.append(payload)
        if s.failure:
            raise s.failure
        data = {"status": "OK", "target_model": route.provider_model, "voice_id": "private-id", "preview_audio": {"data": base64.b64encode(b"sample").decode()},
                "audio": {"url": s.result_url}}
        return httpx.Response(200, json={"output": data, "usage": {"input_tokens": 10, "output_tokens": 20}})

    monkeypatch.setattr(speech, "post", post)
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request",
                        lambda self, request: httpx.Response(200, content=b"speech"))
    s.list = lambda: s.client.get("/audio/voices").json()["voices"]
    s.change = lambda **kw: s.client.post("/audio/voices", json=kw)
    s.generate = lambda key, cap, **kw: s.submit(key, operation="generate", model_id=s.model,
        capability=cap, text="你好", parameters=kw)
    return s


@pytest.mark.parametrize("url", [
    "http://result.aliyuncs.com/sample.wav",
    "http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com.example.org/sample.wav",
    "http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com:8080/sample.wav",
    "https://result.aliyuncs.com@example.org/sample.wav",
    "https://example.org/sample.wav",
])
def test_reject_untrusted_result(url):
    with pytest.raises(ValueError, match="结果地址"):
        speech.result_url(url)


def test_signed_result_retry_only_downloads(library, monkeypatch, caplog):
    s = library
    s.result_url = ("http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a%2Fb.wav"
                    "?Expires=123&Signature=test%2Bvalue%2F%3D&x=1&x=2")
    expected = s.result_url.replace("http:", "https:", 1)
    assert speech.result_url(expected) == expected
    downloads = []

    def download(self, request):
        downloads.append(str(request.url))
        if len(downloads) == 1:
            return httpx.Response(302, headers={"Location": "https://example.org/other"})
        return httpx.Response(200, content=b"RIFFtestWAVE")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", download)
    caplog.set_level(logging.INFO, logger="httpx")
    task = s.generate("signed", speech.SPEAK, voice_id="lingxin")
    failed = s.run(task)
    assert failed["status"] == "save_failed" and "音频已生成" in failed["error"]
    assert downloads == [expected]
    retry = s.client.post("/audio/tasks/control", json={"task_id": task["task_id"], "action": "retry"})
    assert retry.json()["task_id"] == task["task_id"]
    result = s.run(task)
    assert result["status"] == "completed" and result["credits"] == failed["credits"]
    assert s.client.get(result["download_url"]).content == b"RIFFtestWAVE"
    assert downloads == [expected, expected] and len(s.calls) == 1
    assert len(s.db.scalars(select(CreditLedgerEntry).where(CreditLedgerEntry.kind == "usage_settlement")).all()) == 1
    assert "result_id" not in s.db.get(AudioTask, UUID(task["task_id"])).receipt
    assert "Signature=" not in caplog.text + str(failed) + str(result)


def test_multiple_voices_share_only_the_fixed_copy(library):
    s = library
    file = upload(s.client, "three.wav", b"original")
    voices = [s.change(action="reference", name=name, resource_id=file["id"],
                       revision=file["revision"], authorized=True).json()["voice_id"]
              for name in ("甲", "乙", "丙")]
    assert len(set(voices)) == 3
    assert inventory(s.db, s.uid)["used_bytes"] == 16
    assert s.client.delete("/resources/" + file["id"]).is_success
    assert inventory(s.db, s.uid)["used_bytes"] == 8
    for key in voices:
        assert s.client.get(f"/audio/voices/{key}/sample").content == b"original"


def test_reference_lifetime_and_duplicate_registration(library, accounts):
    s = library
    other = accounts[0][1]
    register(other, "other@example.com")
    file = upload(s.client, "voice.wav", b"original")
    args = dict(action="reference", name="旁白", resource_id=file["id"], revision=file["revision"], transcript="原声")
    assert s.change(**args).status_code == 403
    assert s.change(**{**args, "revision": "stale"}, authorized=True).status_code == 409
    key = s.change(**args, authorized=True).json()["voice_id"]
    assert s.client.delete("/resources/" + file["id"]).is_success
    assert inventory(s.db, s.uid)["used_bytes"] == 8
    assert any("/business/audio/" in k for k in manifest(s.db))
    path = f"/audio/voices/{key}/sample"
    assert other.get(path).status_code == 404
    assert s.client.get(path).content == b"original"
    assert s.list()[0]["models"][s.model] == "register"
    first = s.generate("one", speech.CLONE, voice_id=key)
    assert s.generate("two", speech.CLONE, voice_id=key)["task_id"] == first["task_id"]
    assert s.run(first)["status"] == "completed"
    assert s.list()[0]["models"][s.model] == "ready"
    result = s.run(s.generate("three", speech.SPEAK, voice_id=key))
    assert s.client.get(result["download_url"]).content == b"speech"
    assert len(s.calls) == 3 and s.calls[-1]["input"]["voice"] == "private-id"
    assert "private-id" not in str(result) + str(s.list())
    s.failure = Expired("失效")
    assert s.run(s.generate("four", speech.SPEAK, voice_id=key))["status"] == "failed"
    assert s.list()[0]["models"][s.model] == "register"


def test_reference_save_is_idempotent(library):
    s = library
    file = upload(s.client, "voice.wav", b"same recording")
    args = dict(action="reference", name="旁白", resource_id=file["id"],
                revision=file["revision"], authorized=True, transcript="原声")
    headers = {"Idempotency-Key": "voice-reference-1"}
    first = s.client.post("/audio/voices", json=args, headers=headers)
    second = s.client.post("/audio/voices", json=args, headers=headers)
    assert first.status_code == 200 and second.status_code == 200
    assert first.json() == second.json()
    conflict = s.client.post("/audio/voices", json={**args, "name": "另一旁白"}, headers=headers)
    assert conflict.status_code == 409
    assert len([voice for voice in s.list() if voice["name"] in {"旁白", "另一旁白"}]) == 1


def test_instant_reference_meter_and_agent_library(library, monkeypatch):
    from app.integrations.business_tools import collect
    from test_resources import access_for
    from types import SimpleNamespace
    s = library
    model = s.db.get(CatalogModel, UUID(s.model))
    model.prices = {**model.prices, speech.SPEAK: rate(("input:bytes", 1, "1"))}
    s.line.model = "FunAudioLLM/CosyVoice2-0.5B"
    s.line.technical_parameters = {"audio": {"protocol": "siliconflow_audio"}}
    s.db.commit()
    file = upload(s.client, "reference.mp3", b"reference")
    key = s.change(action="reference", name="独白", resource_id=file["id"], revision=file["revision"], authorized=True, transcript="原文").json()["voice_id"]
    access = access_for(s.client, s.db)
    tools = collect(s.db, access)
    listing = tools["audio_voices"].invoke(SimpleNamespace(access=access, factory=s.factory), {})
    assert listing["voices"][0]["models"][s.model] == "instant"

    def instant(route, path, payload):
        assert path == "/audio/speech" and "voice" not in payload
        assert payload["references"][0]["text"] == "原文"
        return httpx.Response(200, content=b"instant")

    monkeypatch.setattr(speech, "post", instant)
    result = s.run(s.generate("instant", speech.SPEAK, voice_id=key))
    assert result["status"] == "completed", result
    assert float(result["credits"]) == 9
    assert s.client.get(result["download_url"]).content == b"instant"


def test_registration_waits_without_creating_again(library, monkeypatch):
    s = library
    file = upload(s.client, "reference.mp3", b"reference")
    key = s.change(action="reference", name="甲", resource_id=file["id"], revision=file["revision"], authorized=True).json()["voice_id"]
    query = speech.enrollment
    calls = []

    def delayed(route, fields):
        calls.append(fields["action"])
        if len(calls) == 2:
            return {"status": "DEPLOYING"}
        return query(route, fields)

    monkeypatch.setattr(speech, "enrollment", delayed)
    row = s.generate("wait", speech.CLONE, voice_id=key)
    assert s.run(row)["status"] == "uncertain"
    assert s.generate("duplicate", speech.CLONE, voice_id=key)["task_id"] == row["task_id"]
    assert s.client.post("/audio/tasks/control", json={"task_id":row["task_id"], "action":"retry"}).is_success
    assert s.run(row)["status"] == "completed"
    assert calls == ["create_voice", "query_voice", "query_voice"]


def test_design_preview_and_copy(library):
    s = library
    assert s.change(action="favorite", voice_id="huan").is_success
    assert any(v["favorite"] for v in s.list())
    task = s.run(s.generate("design", speech.DESIGN, description="沉稳"))
    assert task["status"] == "completed", task
    assert all(v["kind"] != "design" for v in s.list())
    key = s.change(action="save_design", name="小雨", task_id=task["task_id"]).json()["voice_id"]
    copy = s.change(action="copy", name="慢速", voice_id=key, rate=0.8).json()["voice_id"]
    assert inventory(s.db, s.uid)["used_bytes"] == len(b"sample")
    path = task["view_url"]
    version = s.client.get(path).json()["version"]
    assert s.client.delete(path, params={"version": version}).is_success
    for identifier in (key, copy):
        assert s.client.get(f"/audio/voices/{identifier}/sample").content == b"sample"
    assert inventory(s.db, s.uid)["used_bytes"] == len(b"sample")
    assert s.run(s.generate("new", speech.SPEAK, voice_id=copy))["status"] == "completed"
    assert s.calls[-1]["input"]["rate"] == 0.8
    s.line.model = "qwen-audio-3.1-tts-plus"
    s.db.commit()
    assert all(not v["models"] for v in s.list() if v["kind"] == "design")
    assert s.client.post("/audio/tasks", headers={"Idempotency-Key": "wrong"}, json=dict(operation="generate",
        model_id=s.model, capability=speech.SPEAK, text="你好", parameters={"voice_id": key})).status_code == 409
    s.failure = speech.Rejected("额度耗尽")
    assert s.run(s.generate("limit", speech.DESIGN, description="沉稳"))["status"] == "failed"
