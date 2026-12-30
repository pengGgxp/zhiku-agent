import base64
import hashlib
import io
import wave
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from pypdf import PdfWriter
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from app.agent.conversation_context import estimate_request
from app.conversations import attachments, execution
from app.model_runtime.client import ChatProviderConfig, LLMConfigurationError, OpenAICompatibleChatProvider, ToolResponse
from app.models import ChatAttachment, ChatMessage, CreditLedgerEntry, ModelConnection, SiteModelProvider
from auth_helpers import model_id
from pdf_fixtures import make_pdf
from test_auth import accounts, register
from test_chat_attachments import PNG, objects, upload
from test_conversations import client, create, turn
from test_extensions import access_for


def wav_data():
    data = io.BytesIO()
    with wave.open(data, "wb") as audio:
        audio.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        audio.writeframes(b"\x00\x01" * 80)
    return data.getvalue()


def blank_pdf():
    writer = PdfWriter()
    writer.add_blank_page(100, 100)
    data = io.BytesIO()
    writer.write(data)
    return data.getvalue()


def test_textless_pdf_audio_and_image_reach_responses_and_rehydrate(client, objects, monkeypatch):
    from test_conversation_streaming import sse, upstream

    http, db, _ = client
    provider = db.scalar(select(SiteModelProvider).where(SiteModelProvider.model_id == UUID(model_id(http))))
    provider.supports_images = True
    provider.chat_protocol = "responses"
    provider.catalog_model.technical_parameters = {"input_modalities": ["text", "image", "pdf", "audio"]}
    connection = db.get(ModelConnection, provider.connection_id)
    connection.api_protocol = "responses"
    wire = []

    def respond(handler, payload):
        wire.append(payload)
        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream")
        handler.end_headers()
        sse(handler, {"type": "response.completed", "response": {"status": "completed",
            "output": [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "已读"}]}],
            "usage": {"input_tokens": 110, "output_tokens": 9}}})

    data = {"scan.pdf": blank_pdf(), "clip.wav": wav_data(), "figure.png": PNG}
    with upstream(respond) as url:
        connection.base_url = url
        db.commit()
        monkeypatch.setattr(execution, "OpenAICompatibleChatProvider", OpenAICompatibleChatProvider)
        items = {name: upload(http, name, raw).json() for name, raw in data.items()}
        pdf = items["scan.pdf"]
        assert pdf["text_fallback_available"] is False
        assert items["clip.wav"]["kind"] == "audio"
        conversation = create(http, [])["id"]
        events, _ = turn(http, conversation, "对照这三项", attachment_ids=[item["id"] for item in items.values()],
                         attachment_modes={pdf["id"]: "native_pdf"})
        assert events[-1][1]["status"] == "completed", events[-1]
        followup, _ = turn(http, conversation, "重新核对")
        assert followup[-1][1]["status"] == "completed", followup[-1]
        for index, payload in enumerate(wire[:2]):
            parts = [part for message in payload["input"] if isinstance(message.get("content"), list)
                     for part in message["content"]]
            pdf_part = next(part for part in parts if part["type"] == "input_file")
            audio = next(part for part in parts if part["type"] == "input_audio")["audio_url"]
            images = [part for part in parts if part["type"] == "input_image"]
            assert pdf_part["filename"] == "scan.pdf"
            assert base64.b64decode(pdf_part["file_data"].split(",")[1]) == data["scan.pdf"]
            assert audio.startswith("data:audio/wav;base64,") and base64.b64decode(audio.split(",")[1]) == data["clip.wav"]
            if index == 0:
                assert base64.b64decode(images[0]["image_url"].split(",")[1]) == PNG
            else:
                assert not images and items["figure.png"]["resource_id"] in str(parts)
        history = http.get(f"/conversations/{conversation}")
        assert history.json()["messages"][0]["attachments"][0]["input_mode"] == "native_pdf"
        persisted = db.scalar(select(ChatMessage).where(ChatMessage.conversation_id == UUID(conversation), ChatMessage.sequence == 0))
        assert persisted.attachment_manifest[pdf["id"]]["sha256"] == hashlib.sha256(data["scan.pdf"]).hexdigest()
        assert not any(base64.b64encode(raw).decode() in history.text + str(persisted.attachment_manifest) for raw in data.values())
        ledger_before = db.scalars(select(CreditLedgerEntry)).all()
        provider.catalog_model.technical_parameters = {"input_modalities": ["text", "image"]}
        db.commit()
        incompatible = http.post(f"/conversations/{conversation}/messages", json={
            "request_id": str(uuid4()), "model_id": str(provider.model_id), "query": "继续"})
        assert incompatible.status_code == 422 and len(wire) == 2
        assert len(db.scalars(select(CreditLedgerEntry)).all()) == len(ledger_before)
        provider.catalog_model.technical_parameters = {"input_modalities": ["text", "image", "pdf", "audio"]}
        db.commit()
        assert http.delete(f"/chat/attachments/{pdf['id']}").status_code == 204
        continued, _ = turn(http, conversation, "继续")
        assert continued[-1][1]["status"] == "completed" and len(wire) == 3
        assert "历史附件已不可用" in str(wire[-1]) and "file_data" not in str(wire[-1])
        assert "input_audio" in str(wire[-1]) and "input_image" not in str(wire[-1])


def test_pdf_fallback_is_explicit_and_no_hold_for_scan_or_audio_on_text_model(client, objects, monkeypatch):
    http, db, _ = client
    seen = []

    class Provider:
        def __init__(self, config):
            self.config = config

        def complete_with_tools(self, messages, *_args, **_kwargs):
            seen.extend(attachments.model_messages(messages, self.config, self.resource_context))
            return ToolResponse("已读", [])

    monkeypatch.setattr(execution, "OpenAICompatibleChatProvider", Provider)
    scan = upload(http, "scan.pdf", blank_pdf()).json()
    pdf = upload(http, "text.pdf", make_pdf()).json()
    audio = upload(http, "clip.wav", wav_data()).json()
    conversation_id = create(http, [])["id"]
    path = f"/conversations/{conversation_id}/messages"
    ledger_before = db.scalars(select(CreditLedgerEntry)).all()
    for item in (scan, audio):
        response = http.post(path, json={"request_id": str(uuid4()), "model_id": model_id(http), "attachment_ids": [item["id"]]})
        assert response.status_code == 422, response.text
    assert len(db.scalars(select(CreditLedgerEntry)).all()) == len(ledger_before) and not seen
    assert pdf["text_fallback_available"] is True
    done, _ = turn(http, conversation_id, "读文档", attachment_ids=[pdf["id"]], attachment_modes={pdf["id"]: "parsed_text"})
    assert done[-1][1]["status"] == "completed", done[-1]
    assert "PDF 提取文字（不含页面图像）" in str(seen) and "<user_attachment" in str(seen)
    assert "file_data" not in str(seen)


def test_audio_validation_and_tool_reference_authorization(accounts, objects):
    (owner, outsider, _), db = accounts
    register(owner)
    register(outsider, "media-outsider@example.com")
    audio = wav_data()
    assert upload(owner, "fake.wav", audio[:-1]).status_code == 415
    assert upload(owner, "fake.mp3", b"ID3" + b"\0" * 500).status_code == 415
    assert upload(owner, "fake.mp3", audio).status_code == 415
    mp3_frame = bytes.fromhex("fffb9064") + bytes(413)
    valid_mp3 = upload(owner, "short.mp3", mp3_frame * 3)
    assert valid_mp3.status_code == 201 and valid_mp3.json()["content_type"] == "audio/mpeg"
    assert upload(owner, "broken.mp3", mp3_frame * 2 + mp3_frame[:256]).status_code == 415
    stored = upload(owner, "tool.png", PNG).json()
    image = {"type": "model_image", "resource_id": stored["resource_id"], "filename": "tool.png", "content_type": "image/png",
             "sha256": hashlib.sha256(PNG).hexdigest(), "size_bytes": len(PNG)}
    messages = [{"role": "user", "content": [image]}]
    factory = sessionmaker(bind=db.get_bind())
    config = ChatProviderConfig("http://localhost", "fake", "m", supports_images=True)
    assert estimate_request(config, messages) > 1000
    context = (factory, access_for(owner, db))
    assert "base64," in str(attachments.model_messages(messages, config, context))
    with pytest.raises(LLMConfigurationError, match="不存在"):
        attachments.model_messages(messages, config, (factory, access_for(outsider, db)))
    key = db.get(ChatAttachment, UUID(stored["id"])).object_key
    changed = PNG + b"changed"
    objects[key] = changed
    materialized = attachments.model_messages(messages, config, context)
    assert base64.b64encode(changed).decode() in str(materialized)


@pytest.mark.parametrize("inline", [True, False])
def test_deleted_tool_image_does_not_block_followup(client, objects, inline):
    http, db, _ = client
    stored = upload(http, "temporary.png", PNG).json()
    key = db.get(ChatAttachment, UUID(stored["id"])).object_key
    context = (sessionmaker(bind=db.get_bind()), access_for(http, db))
    config = ChatProviderConfig("http://localhost", "fake", "m", supports_images=True)
    part = {"type": "model_image", "resource_id": stored["resource_id"], "content_type": "image/png",
            "sha256": hashlib.sha256(PNG).hexdigest(), "size_bytes": len(PNG), "data": PNG}
    receipt = {"role": "tool", "tool_call_id": "see", "content": '{"ok":true}'}
    messages = [{**receipt, "_image_input": part}] if inline else [receipt, {"role": "user", "content": [part]}]
    first = attachments.model_messages(messages, config, context)
    assert first[0]["_image_input"]["data"] == PNG if inline else "base64," in str(first)
    del objects[key]
    messages.append({"role": "tool", "tool_call_id": "cleanup", "content": "done"})
    for _ in range(2):
        wire = attachments.model_messages(messages, config, context)
        assert wire[0] == receipt and wire[-1] == messages[-1]
        if not inline:
            assert wire[1]["content"][0]["type"] == "text"
        assert "base64," not in str(wire) and "model_image" not in str(wire)


def test_idless_history_tool_image_does_not_require_image_capability(client, objects):
    http, db, _ = client
    old_image = {"type": "model_image", "content_type": "image/png", "data": PNG,
                 "sha256": hashlib.sha256(PNG).hexdigest(), "size_bytes": len(PNG)}
    reference = [{"role": "user", "content": [old_image]},
                 {"role": "tool", "content": "已读取", "_image_input": old_image}]
    config = ChatProviderConfig("http://localhost", "fake", "m", supports_attachments=False)
    projected = [attachments.project_historical_media(db, access_for(http, db), msg) for msg in reference]
    assert not attachments.required_modalities(projected) and not attachments.has_attachments(projected)
    assert attachments.HISTORY_UNAVAILABLE in str(projected[0])
    assert projected[1] == {"role": "tool", "content": "已读取"}
    assert reference[0]["content"][0]["data"] == PNG
    with pytest.raises(HTTPException, match="当前模型不支持附件"):
        attachments.validate_messages(reference, config)
