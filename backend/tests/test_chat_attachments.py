import base64
from dataclasses import replace
from datetime import timedelta
import hashlib
import io
import struct
import zlib
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.identity import auth
from app.conversations import attachments as attachments, execution as chat
from app.agent.conversation_context import estimate_input
from app.model_runtime.client import ChatProviderConfig, LLMConfigurationError, OpenAICompatibleChatProvider, ToolResponse
from app.models import ChatAttachment, CreditLedgerEntry, SiteModelProvider
from test_auth import accounts, register
from test_conversations import client, create, turn
from auth_helpers import model_id

def png_chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


PNG = (b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
       + png_chunk(b"IDAT", zlib.compress(b"\x00\xff\x00\x00")) + png_chunk(b"IEND", b""))


@pytest.fixture
def objects(monkeypatch):
    values = {}
    monkeypatch.setattr(attachments, "upload_fileobj", lambda source, key, mime: values.update({key: source.read()}))
    from app.files import downloads as storage_downloads
    from app.files import cache as storage_cache
    for module in (storage_downloads, storage_cache):
        monkeypatch.setattr(module, "download_range_fileobj", lambda key, start, end: io.BytesIO(values[key][start:end+1]))
    from test_cloud_computer_mount import MemoryMount
    storage = MemoryMount(); storage.objects = values
    monkeypatch.setattr("app.files.shared.backend", lambda _db: storage)
    return values


def upload(http, filename="note.txt", data=b"Private attached facts"):
    return http.post("/chat/attachments", files={"file": (filename, data, "application/octet-stream")})


def test_video_upload_is_a_workspace_reference(accounts, objects):
    (owner, _, _), db = accounts
    register(owner)
    assert upload(owner, "bad.mp4", b"not a video").status_code == 415
    data = b"\x00\x00\x00\x14ftypisom\x00\x00\x00\x00isom"
    response = upload(owner, "片段.MP4", data)
    assert response.status_code == 201, response.text
    item = response.json()
    assert item["kind"] == "video" and item["content_type"] == "video/mp4"
    assert owner.get(f"/chat/attachments/{item['id']}/content").content == data
    row = db.get(ChatAttachment, UUID(item["id"]))
    parts = attachments.user_content("分析", [row])
    assert len(parts) == 2 and parts[1]["type"] == "text"
    assert row.resource_path in parts[1]["text"] and item["resource_id"] in parts[1]["text"]


def test_attachment_ownership_expiry_and_deletion(accounts, objects):
    (owner, outsider, anonymous), db = accounts
    register(owner)
    register(outsider, "outsider@example.com")
    response = upload(owner)
    assert response.status_code == 201, response.text
    item = response.json()
    assert {"id", "filename", "content_type", "size_bytes", "kind", "resource_id", "version"} <= set(item)
    assert "object_key" not in response.text and "Private attached" not in response.text
    path = f"/chat/attachments/{item['id']}"
    assert outsider.get(path + "/content").status_code == 404
    assert anonymous.get(path + "/content").status_code == 401
    assert outsider.delete(path).status_code == 404
    assert outsider.get(path + "/content").status_code == 404
    result = owner.get(path + "/content")
    assert result.content == b"Private attached facts" and "no-store" in result.headers["cache-control"]
    assert owner.delete(path).status_code == 204
    assert owner.get(path + "/content").status_code == 404
    fresh = upload(owner).json()
    row = db.get(ChatAttachment, UUID(fresh["id"]))
    row.created_at = auth.now() - timedelta(hours=25)
    db.commit()
    assert owner.get(f"/chat/attachments/{row.id}/content").status_code == 200
    deleted = []
    attachments.cleanup(db, SimpleNamespace(delete=lambda key: deleted.append(key)))
    assert not deleted and len(db.scalars(select(ChatAttachment)).all()) == 2


@pytest.mark.parametrize("name,data,code", [
    ("a.exe", b"data", 415), ("a.txt", b"", 422), ("../a.txt", b"text", 415),
    ("a.png", b"not an image", 415), ("a.pdf", b"%PDF-fake", 415),
    ("a.txt", b"x" * 100_001, 413), ("a.png", PNG[:-3], 415),
    ("binary.txt", b"\x00binary", 415),
], ids=["suffix", "empty", "path", "fake-image", "fake-pdf", "text-limit", "truncated-png", "binary"])
def test_invalid_uploads_do_not_store_files(accounts, objects, name, data, code):
    (owner, _, _), db = accounts
    register(owner)
    response = upload(owner, name, data)
    assert response.status_code == code, response.text
    assert not objects and not db.scalars(select(ChatAttachment)).all()


def test_pdf_scan_no_paid_ocr_and_office_text(accounts, objects):
    from pypdf import PdfWriter
    from docx import Document
    from openpyxl import Workbook
    (owner, _, _), _db = accounts
    register(owner)
    writer = PdfWriter()
    writer.add_blank_page(width=100, height=100)
    data = io.BytesIO(); writer.write(data)
    result = upload(owner, "scan.pdf", data.getvalue())
    assert result.status_code == 201 and result.json()["text_fallback_available"] is False
    document = Document(); document.add_paragraph("paragraph")
    document.add_table(rows=1, cols=1).cell(0, 0).text = "table fact"
    data = io.BytesIO(); document.save(data)
    assert upload(owner, "facts.docx", data.getvalue()).status_code == 201
    workbook = Workbook(); workbook.active.append(["sheet fact", 123])
    data = io.BytesIO(); workbook.save(data)
    assert upload(owner, "facts.xlsx", data.getvalue()).status_code == 201


def test_encrypted_pdf_attachment_preserves_original_and_reports_password(accounts, objects):
    from pdf_fixtures import make_pdf
    (owner, _, _), _db = accounts
    register(owner)
    content = make_pdf(password="")
    result = upload(owner, "permissions.pdf", content)
    assert result.status_code == 201, result.text
    identifier = result.json()["id"]
    assert owner.get(f"/chat/attachments/{identifier}/content").content == content
    locked = upload(owner, "locked.pdf", make_pdf(password="secret"))
    assert locked.status_code == 415
    assert "需要打开密码" in locked.json()["detail"]
    assert "损坏" not in locked.json()["detail"]
    broken = upload(owner, "broken.pdf", b"%PDF-1.7\ninvalid")
    assert broken.status_code == 415
    assert "已损坏或格式无效" in broken.json()["detail"]


def test_model_capability_is_explicit_and_multimodal_protocols(accounts, objects):
    assert attachments.image_size(PNG, ".png") == (1, 1)
    (owner, _, _), db = accounts
    register(owner)
    row = db.get(ChatAttachment, UUID(upload(owner, "image.png", PNG).json()["id"]))
    from test_extensions import access_for
    from sqlalchemy.orm import sessionmaker
    context = (sessionmaker(bind=db.get_bind()), access_for(owner, db))
    messages = [{"role": "user", "content": attachments.user_content("Look", [row])}]
    config = ChatProviderConfig("https://example.com/v1", "test", "vision", supports_images=True)
    original = repr(messages)
    for protocol in ("chat_completions", "responses"):
        provider = OpenAICompatibleChatProvider(config=replace(config, api_protocol=protocol))
        provider.resource_context = context
        payload = provider._payload(messages, stream=True)
        content = payload["messages"][0]["content"] if protocol == "chat_completions" else payload["input"][0]["content"]
        assert content[0]["type"] == ("text" if protocol == "chat_completions" else "input_text")
        image = content[-1]
        assert image["type"] == ("image_url" if protocol == "chat_completions" else "input_image")
        url = image["image_url"]["url"] if protocol == "chat_completions" else image["image_url"]
        assert base64.b64decode(url.split(",")[1]) == PNG
        assert "private-key" not in repr(payload) and "chat_image" not in repr(payload)
    assert repr(messages) == original
    assert estimate_input(messages) > 1000
    summary = attachments.summary_content(messages)
    assert summary[1]["type"] == "chat_image" and "private-key" not in summary[0]["text"]
    with pytest.raises(LLMConfigurationError, match="图片"):
        attachments.model_messages(messages, replace(config, supports_images=False))
    objects[row.object_key] = b"tampered"
    with pytest.raises(LLMConfigurationError, match="变更|校验"):
        attachments.model_messages(messages, config, context)


def test_unattached_history_keeps_existing_checkpoint_digest():
    from app.agent.conversation_context import digest, source_digest
    row = SimpleNamespace(id=uuid4(), sequence=0, role="user", content="prior message", status="completed",
        encrypted_continuation=None, citations=[], attachments=[])
    legacy = [(str(row.id), 0, "user", "prior message", "completed", None, [])]
    assert source_digest([row]) == digest(legacy)
    row.attachments = [SimpleNamespace(id=uuid4(), content_hash="a" * 64)]
    assert source_digest([row]) != digest(legacy)


def test_send_history_retry_and_no_extra_attachment_charge(client, objects, monkeypatch):
    http, db, captured = client
    selected = db.scalar(select(SiteModelProvider).where(SiteModelProvider.model_id == UUID(model_id(http))))
    selected.supports_images = True
    db.commit()
    calls = []
    fail = False
    class Provider:
        def complete_with_tools(self, messages, tools, *, tool_choice):
            calls.append(messages)
            if fail:
                from app.model_runtime.client import LLMProviderError
                raise LLMProviderError("test interruption")
            return ToolResponse(content="附件中的内容", tool_calls=[])
    monkeypatch.setattr(chat, "OpenAICompatibleChatProvider", lambda **_: Provider())
    image = upload(http, "image.png", PNG)
    assert image.status_code == 201, image.text
    document = upload(http).json()
    conv = create(http, [])
    before = db.scalars(select(CreditLedgerEntry)).all()
    events, payload = turn(http, conv["id"], None, attachment_ids=[image.json()["id"], document["id"]])
    assert events[-1][1]["status"] == "completed", events[-1]
    assert any(part["type"] == "chat_image" for part in calls[0][-1]["content"])
    assert any(part["type"] == "chat_document" for part in calls[0][-1]["content"])
    detail = http.get(f"/conversations/{conv['id']}").json()
    assert len(detail["messages"][0]["attachments"]) == 2
    assert detail["messages"][0]["content"] == ""
    assert "object_key" not in str(detail) and "Private attached facts" not in str(detail)
    duplicate = http.post(f"/conversations/{conv['id']}/messages", json=payload)
    assert duplicate.status_code == 200 and len(calls) == 1
    fail = True
    failed, _ = turn(http, conv["id"], "followup")
    assert failed[-1][1]["status"] == "failed"
    fail = False
    retried, _ = turn(http, conv["id"], None, retry_message_id=failed[-1][1]["id"])
    assert retried[-1][1]["status"] == "completed"
    assert any(part["type"] == "chat_image" for part in calls[-1][1]["content"])
    # Incompatible history is rejected before a hold or a new message.
    selected.supports_images = False; db.commit()
    count = len(db.scalars(select(CreditLedgerEntry)).all())
    result = http.post(f"/conversations/{conv['id']}/messages", json={
        "request_id": str(uuid4()), "model_id": str(selected.model_id), "query": "next"})
    assert result.status_code == 422 and len(calls) == 3
    assert len(db.scalars(select(CreditLedgerEntry)).all()) == count
    assert http.delete(f"/conversations/{conv['id']}").status_code == 204
    assert http.get(f"/chat/attachments/{document['id']}/content").status_code == 200
    attachments.cleanup(db, SimpleNamespace(delete=lambda key: objects.pop(key)))
    assert objects


@pytest.mark.parametrize("remove_access", [False, True])
def test_steering_checks_references_at_admission_and_keeps_attachments(client, objects, monkeypatch, remove_access):
    from sqlalchemy.orm import Session
    from app.conversations import jobs as conversation_jobs
    from app.models import Document
    from test_conversations import add_document, add_library

    http, db, _ = client
    library = add_library(db)
    document = add_document(db, library, "referenced text")
    selected = db.scalar(select(SiteModelProvider).where(SiteModelProvider.model_id == UUID(model_id(http))))
    selected.supports_images = True
    db.commit()
    document_id = document.id
    engine = db.get_bind()
    image = upload(http, "added.png", PNG).json()
    attachment = upload(http, "added.txt").json()
    chat_id = create(http, [])["id"]
    request_id, message_id = str(uuid4()), str(uuid4())
    path = f"/conversations/{chat_id}/requests/{request_id}/steer"
    payload = {"message_id": message_id, "text": "对照 @资料.pdf",
        "attachment_ids": [image["id"], attachment["id"]], "document_ids": [str(document_id)]}
    calls = []

    def stream(self, messages, tools, **_):
        calls.append(messages)
        if len(calls) == 1:
            assert http.post(path, json=payload).json()["status"] == "pending"
            if remove_access:
                with Session(engine) as changed:
                    changed.get(Document, document_id).is_active = False
                    changed.commit()
        text = f"回答 {len(calls)}"
        yield "delta", {"text": text}
        yield "complete", ToolResponse(text, [])

    monkeypatch.setattr(conversation_jobs, "queue_title", lambda *_: None)
    monkeypatch.setattr(OpenAICompatibleChatProvider, "stream_with_tools", stream)
    monkeypatch.setattr(chat, "OpenAICompatibleChatProvider", OpenAICompatibleChatProvider)
    events, _ = turn(http, chat_id, "请分析", request_id=request_id)
    assert events[-1][1]["status"] == "completed"
    blocks = [block for block in events[-1][1]["display_blocks"] if block["type"] == "user"]
    if remove_access:
        assert len(calls) == 1 and blocks == []
        assert any(name == "steering_rejected" and data["id"] == message_id for name, data in events)
        assert http.post(path, json=payload).json()["status"] == "rejected"
    else:
        assert len(calls) == 2
        parts = calls[1][-1]["content"]
        assert any(part["type"] == "chat_image" and part["attachment_id"] == image["id"] for part in parts)
        assert any(part["type"] == "chat_document" for part in parts)
        assert any(str(document_id) in part.get("text", "") for part in parts)
        assert [item["id"] for item in blocks[0]["attachments"]] == [image["id"], attachment["id"]]
        assert blocks[0]["document_mentions"][0]["id"] == str(document_id)
        assert http.post(path, json=payload).json()["status"] == "accepted"
        saved = http.get(f"/conversations/{chat_id}").json()["messages"][-1]
        assert [block for block in saved["display_blocks"] if block["type"] == "user"] == blocks
        assert "object_key" not in str(saved) and "Private attached facts" not in str(saved)


def test_text_model_accepts_documents_rejects_image_before_hold(client, objects, monkeypatch):
    http, db, _ = client
    conv = create(http, [])
    image = upload(http, "image.png", PNG).json()
    payload = {"request_id": str(uuid4()), "model_id": model_id(http), "attachment_ids": [image["id"]]}
    count = len(db.scalars(select(CreditLedgerEntry)).all())
    assert http.post(f"/conversations/{conv['id']}/messages", json=payload).status_code == 422
    assert len(db.scalars(select(CreditLedgerEntry)).all()) == count
    document = upload(http).json()
    monkeypatch.setattr(chat, "OpenAICompatibleChatProvider", lambda **_: SimpleNamespace(
        complete_with_tools=lambda *args, **kwargs: ToolResponse(content="Read", tool_calls=[])))
    events, _ = turn(http, conv["id"], None, attachment_ids=[document["id"]])
    assert events[-1][1]["status"] == "completed"
    row = db.get(ChatAttachment, UUID(document["id"]))
    assert any(part["type"] == "chat_document" for part in attachments.user_content("", [row]))


def test_admin_image_capability_roundtrip(accounts, monkeypatch):
    from test_model_connections import configure_model, connection, model
    from test_shared_providers import setup_site, standard_model
    http, db, _ = setup_site(accounts, monkeypatch)
    c = connection(http)
    response = http.post("/site/admin/llm-providers", json={**model(c, model_id=standard_model(db)), "supports_images": True})
    assert response.status_code == 201, response.text
    provider = response.json()
    assert provider["supports_images"]
    configure_model(http, provider, 3)
    enabled = http.put(f"/site/admin/llm-providers/{provider['id']}",
        json={**model(c, enabled=True), "version": provider["version"], "supports_images": True})
    assert enabled.status_code == 200, enabled.text
    assert http.get(f"/site/admin/llm-providers/{provider['id']}").json()["supports_images"]
    public = http.get("/models/available").json()["providers"][0]
    assert public["supports_images"] and "base_url" not in public


@pytest.mark.parametrize("protocol", ["chat_completions", "responses"])
def test_images_reach_actual_http_stream_and_usage_is_authoritative(accounts, objects, protocol):
    from test_conversation_streaming import upstream, sse
    seen = []
    (owner, _, _), db = accounts
    register(owner)
    row = db.get(ChatAttachment, UUID(upload(owner, "image.png", PNG).json()["id"]))
    from test_extensions import access_for
    from sqlalchemy.orm import sessionmaker
    def respond(handler, payload):
        seen.append(payload)
        handler.send_response(200); handler.send_header("Content-Type", "text/event-stream"); handler.end_headers()
        if protocol == "responses":
            sse(handler, {"type": "response.output_text.delta", "delta": "看到了图片"})
            sse(handler, {"type": "response.completed", "response": {"status": "completed",
                "output": [{"type": "message", "role": "assistant",
                    "content": [{"type": "output_text", "text": "看到了图片"}]}],
                "usage": {"input_tokens": 235, "output_tokens": 12}}})
        else:
            sse(handler, {"choices": [{"delta": {"content": "看到了图片"}, "finish_reason": "stop"}]})
            sse(handler, {"choices": [], "usage": {"prompt_tokens": 235, "completion_tokens": 12}})
    with upstream(respond) as url:
        provider = OpenAICompatibleChatProvider(config=ChatProviderConfig(
            url, "test-only", "vision", api_protocol=protocol, supports_images=True))
        provider.resource_context = (sessionmaker(bind=db.get_bind()), access_for(owner, db))
        events = list(provider.stream_with_tools([{"role": "user", "content": attachments.user_content("", [row])}], []))
    assert events[0] == ("delta", {"text": "看到了图片"})
    assert events[-1][1].usage.prompt_tokens == 235 and events[-1][1].usage.completion_tokens == 12
    assert "data:image/png;base64," in repr(seen) and "private-key" not in repr(seen)


def test_compaction_treats_images_as_images_and_retains_original(client, objects, monkeypatch):
    from test_conversation_streaming import context_fixture, summary_provider, compact
    from app.models import ChatMessage, ContextCheckpoint
    http, db, conversation, provider = context_fixture(client, length=60, capacity=26000)
    db.scalar(select(SiteModelProvider).where(SiteModelProvider.model_id == UUID(provider))).supports_images = True
    item = upload(http, "image.png", PNG).json()
    original = db.scalar(select(ChatMessage).where(
        ChatMessage.conversation_id == UUID(conversation), ChatMessage.sequence == 0))
    original.attachments.append(db.get(ChatAttachment, UUID(item["id"])))
    db.commit(); db.expire_all()
    calls = summary_provider(monkeypatch)
    events = compact(http, conversation, provider)
    assert events[-1][1]["status"] == "completed", events
    summary = calls[0][1]["content"]
    assert summary[1]["type"] == "chat_image"
    assert "_chat/" not in summary[0]["text"]
    assert "record-3" in summary[0]["text"] and "record-4" in summary[0]["text"]
    db.expire_all()
    assert db.get(ChatMessage, original.id).attachments[0].id == UUID(item["id"])
    assert db.scalars(select(ContextCheckpoint)).first().through_sequence == 7


def test_attachment_disabled_route_reuses_same_version_text_without_download(client, objects, monkeypatch):
    from app.files import cache, quotas
    from app.model_runtime.client import LLMUsage
    from app.models import ChatMessage, ConversationContext
    from pdf_fixtures import make_pdf
    from test_agent_media import blank_pdf
    from test_conversation_streaming import compact, context_fixture

    # Leave room for tool schemas so the follow-up precedes explicit compaction.
    http, db, conversation, provider = context_fixture(client, length=45, capacity=26000)
    selected = db.scalar(select(SiteModelProvider).where(SiteModelProvider.model_id == UUID(provider)))
    selected.catalog_model.technical_parameters = {"input_modalities": ["text"], "supports_attachments": False}
    db.commit()
    note = upload(http, "note.txt", b"Historic TXT canary").json()
    pdf = upload(http, "parsed.pdf", make_pdf()).json()
    scan = upload(http, "old-scan.pdf", blank_pdf()).json()
    original = db.scalar(select(ChatMessage).where(
        ChatMessage.conversation_id == UUID(conversation), ChatMessage.sequence == 0))
    original.attachments.extend(db.get(ChatAttachment, UUID(item["id"])) for item in (note, pdf, scan))
    # 保留没有冻结清单的历史形态：旧 PDF 按原有的提取文字语义处理。
    original.attachment_manifest = {}
    original.created_at = auth.now()
    db.commit()
    pdf_text = db.get(ChatAttachment, UUID(pdf["id"])).text_content

    def reject_download(*_args, **_kwargs):
        pytest.fail("同版本提取文字不应下载或预留下载额度")

    monkeypatch.setattr(cache, "read_bytes", reject_download)
    monkeypatch.setattr(quotas, "reserve_download", reject_download)
    history_url = f"/conversations/{conversation}/context?model_id={provider}"
    preview = http.get(history_url)
    assert preview.status_code == 200 and preview.json()["eligible"]
    saved = db.get(ConversationContext, UUID(conversation)).encrypted_suffix
    fresh = http.post(f"/conversations/{conversation}/messages", json={
        "request_id": str(uuid4()), "model_id": provider, "query": "新附件仍不可用", "attachment_ids": [note["id"]]})
    assert fresh.status_code == 422

    seen = []
    class Model:
        def __init__(self, config):
            self.config = config

        def stream_with_tools(self, messages, *_args, **_kwargs):
            seen.append(str(attachments.model_messages(messages, self.config, self.resource_context)))
            self.last_usage = LLMUsage(prompt_tokens=100, completion_tokens=5)
            yield "complete", ToolResponse("整理后的简短内容", [], self.last_usage)

        complete_with_tools = stream_with_tools

    monkeypatch.setattr(chat, "OpenAICompatibleChatProvider", Model)
    events, _ = turn(http, conversation, "续问")
    assert events[-1][1]["status"] == "completed", events[-1]
    assert "Historic TXT canary" in seen[0] and pdf_text.splitlines()[0] in seen[0]
    assert attachments.HISTORY_UNAVAILABLE in seen[0] and "input_file" not in seen[0]
    db.expire_all()
    from app.agent.context_windows import decrypt_items
    current = db.get(ConversationContext, UUID(conversation)).encrypted_suffix
    assert decrypt_items(current)[:8] == decrypt_items(saved)
    events = compact(http, conversation, provider)
    assert events[-1][1]["status"] == "completed", events[-1]
    assert "Historic TXT canary" in seen[-1] and pdf_text.splitlines()[0] in seen[-1]


def test_replaced_history_is_omitted_without_revalidating_by_download(client, objects, monkeypatch):
    from app.files import cache
    from app.models import ChatMessage, WorkspaceFile
    from test_extensions import access_for

    http, db, _ = client
    item = upload(http, "replace.txt", b"historical secret").json()
    row = db.get(ChatAttachment, UUID(item["id"]))
    saved = attachments.attachment_manifest([row], None)
    message = ChatMessage(content="hello", attachments=[row], attachment_manifest=saved)
    part = attachments.historical_user_content(message)[-1]
    access = access_for(http, db)
    assert attachments.read_historical_attachment_text(db, access, part) == "historical secret"
    monkeypatch.setattr(cache, "read_bytes", lambda *_: pytest.fail("历史校验不读取原文件"))
    objects[row.object_key] = b"replacement data!"  # 同大小、不同 ETag。
    assert attachments.read_historical_attachment_text(db, access, part) is None
    visible = attachments.project_historical_media(db, access, {"role": "user", "content": [part]})
    assert visible["content"] == [{"type": "text", "text": attachments.HISTORY_UNAVAILABLE}]
    assert not db.get(WorkspaceFile, row.resource_file_id).deleted_at
    assert row.content_hash == saved[str(row.id)]["sha256"] and row.text_content == "historical secret"


def test_history_receipts_rebuild_same_page_and_remove_revoked_text_before_next_sample(client, objects, monkeypatch):
    from app.agent.context_windows import decrypt_items
    from app.agent.tool_result_reads import HISTORY_RECEIPT_NOTICE
    from app.files import cache, quotas
    from app.model_runtime.client import ToolCall
    from app.models import AgentToolExecution, ChatMessage, WorkspaceFile
    from test_agent_continuation import assistant, fresh_manager, restart, tool_message

    http, _, _ = client
    db, manager = fresh_manager(client)
    manager.config = replace(manager.config, supports_attachments=False)
    resource = upload(http, "old-receipt.txt", b"verified-receipt-canary").json()
    attachment = db.get(ChatAttachment, UUID(resource["id"]))
    row = ChatMessage(conversation_id=manager.conversation_id, sequence=1, role="user", content="plain history",
        attachments=[attachment], attachment_manifest=attachments.attachment_manifest([attachment], None))
    db.add(row)
    db.commit()

    def reject_download(*_a, **_kw):
        pytest.fail("历史工具回执不得下载原附件或预留下载额度")

    monkeypatch.setattr(cache, "read_bytes", reject_download)
    monkeypatch.setattr(quotas, "reserve_download", reject_download)

    def save(call, invoke):
        manager.record([assistant([call])], "model", f"model:{call.id}")
        identifier = manager.begin_tool(call)
        result = invoke(call.arguments)
        manager.finish_tool(identifier, tool_message(call, result), 1800)
        return identifier, result

    interval = {"start_sequence": 1, "end_sequence": 8}
    direct, original = save(ToolCall("original", "read_conversation_history", interval), manager.read_original)
    assert original["messages"][0]["attachments"][0]["text"] == "verified-receipt-canary"
    page, original_page = save(ToolCall("page", "read_conversation_history", {**interval, "limit": 170}), manager.read_original)
    assert "verified-receipt-canary" in original_page["text"] and original_page["next_offset"] == 170
    before_attachment, early_page = save(
        ToolCall("early", "read_conversation_history", {**interval, "limit": 60}), manager.read_original)
    assert "verified-receipt-canary" not in early_page["text"]
    nested, original_nested = save(ToolCall("nested", "read_tool_result", {"result_id": str(page), "field": "text"}),
        manager.read_result)
    assert original_nested["text"] == original_page["text"]
    leaf, _ = save(ToolCall("leaf", "read_tool_result", {"result_id": str(nested), "field": "text"}), manager.read_result)
    stored = {identifier: db.get(AgentToolExecution, identifier, populate_existing=True).encrypted_result
              for identifier in (direct, page, nested, leaf)}

    # 旧范围可包含未来序号，但重建不得加入后来才创建的消息。
    db.add(ChatMessage(conversation_id=manager.conversation_id, sequence=2, role="assistant", content="newer-answer-canary",
                       created_at=auth.now() + timedelta(seconds=2)))
    db.commit()
    assert manager.read_result({"result_id": str(page), "field": "text"})["text"] == original_page["text"]
    assert manager.read_result({"result_id": str(leaf), "field": "text"})["text"] == original_page["text"]
    assert "newer-answer-canary" not in manager.read_result({"result_id": str(direct)})["text"]
    assert "verified-receipt-canary" in str(manager.messages)
    assert "verified-receipt-canary" not in str(manager._summary_input([], 64000))
    assert "plain history" in str(manager._summary_input([], 64000))

    resource_row = db.get(WorkspaceFile, attachment.resource_file_id)
    resource_row.deleted_at = auth.now()
    db.commit()
    again = manager.prepare(manager.messages, [], lambda _: None, lambda: None)
    assert "plain history" in str(again) and HISTORY_RECEIPT_NOTICE in str(again)
    assert "verified-receipt-canary" not in str(again)
    for identifier in (page, nested, leaf):
        assert HISTORY_RECEIPT_NOTICE in manager.read_result({"result_id": str(identifier)})["text"]
    # 失权只替换无法重建的页；未触及附件的原页仍按原位置保留。
    assert manager.read_result({"result_id": str(before_attachment), "field": "text"})["text"] == early_page["text"]
    assert manager.read_result({"result_id": str(page), "field": "text"}) == {"notice": HISTORY_RECEIPT_NOTICE}
    resumed = restart(db, manager)
    assert "verified-receipt-canary" not in str(resumed.messages)
    assert {message["tool_call_id"] for message in resumed.messages if message["role"] == "tool"} == {
        "original", "page", "early", "nested", "leaf"}
    for identifier, value in stored.items():
        receipt = db.get(AgentToolExecution, identifier, populate_existing=True).encrypted_result
        assert receipt == value
        assert "verified-receipt-canary" in decrypt_items(receipt)[0]["message"]["content"]


def test_native_attachment_download_keeps_quota_metering(client, objects, monkeypatch):
    from sqlalchemy.orm import sessionmaker
    from app.files import quotas
    from test_extensions import access_for

    http, db, _ = client
    item = upload(http, "new.png", PNG).json()
    row = db.get(ChatAttachment, UUID(item["id"]))
    part = attachments.user_content("查看", [row])
    config = ChatProviderConfig("http://localhost", "fake", "m", supports_images=True)
    charged = []
    real_reserve = quotas.reserve_download

    def reserve(db, access, amount, resource):
        charged.append((amount, resource))
        return real_reserve(db, access, amount, resource)

    monkeypatch.setattr(quotas, "reserve_download", reserve)
    pool = sessionmaker(bind=db.get_bind())
    result = attachments.model_messages([{"role": "user", "content": part}], config, (pool, access_for(http, db)))
    assert "base64," in str(result)
    assert charged == [(len(PNG), f"model_read:{item['resource_id']}:1")]
