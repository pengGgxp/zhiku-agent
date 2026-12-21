"""主动重试仍使用原附件、冻结模式及正常的权限检查。"""

import base64
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from app.conversations import attachments, execution
from app.files import quotas
from app.model_runtime.client import LLMUsage, ToolResponse
from app.models import (
    ChatAttachment, ChatMessage, Conversation, CreditLedgerEntry, ModelConnection, SiteModelProvider, User, WorkspaceFile,
)
from auth_helpers import model_id
from pdf_fixtures import make_pdf
from test_agent_media import blank_pdf
from test_chat_attachments import objects, upload
from test_cloud_computer_mount import MemoryMount
from test_conversations import client, create, turn


@pytest.fixture
def failed_pdf(client, objects, monkeypatch):
    http, db, _ = client
    provider = db.scalar(select(SiteModelProvider).where(SiteModelProvider.model_id == UUID(model_id(http))))
    provider.catalog_model.technical_parameters = {"input_modalities": ["text", "pdf"]}
    provider.chat_protocol = db.get(ModelConnection, provider.connection_id).api_protocol = "responses"
    db.commit()
    calls = []

    class Model:
        def __init__(self, config):
            self.config = config

        def stream_with_tools(self, messages, *_args, **_kwargs):
            calls.append(attachments.model_messages(messages, self.config, self.resource_context))
            self.last_usage = LLMUsage(prompt_tokens=100, completion_tokens=10)
            yield "complete", ToolResponse("已处理", [], self.last_usage)

        complete_with_tools = stream_with_tools

    monkeypatch.setattr(execution, "OpenAICompatibleChatProvider", Model)

    def setup(data, manifest):
        result = upload(http, "original.pdf", data)
        assert result.status_code == 201, result.text
        row = db.get(ChatAttachment, UUID(result.json()["id"]))
        identifier = create(http)["id"]
        conversation = db.get(Conversation, UUID(identifier))
        user = ChatMessage(conversation_id=conversation.id, sequence=0, role="user", content="复核原附件",
            status="completed", attachments=[row], attachment_manifest=manifest(row))
        failed = ChatMessage(conversation_id=conversation.id, sequence=1, role="assistant", content="",
            status="failed", request_id=uuid4())
        db.add_all([user, failed])
        conversation.next_sequence = 2
        db.commit()
        return identifier, str(failed.id), row

    return setup, calls


@pytest.mark.parametrize("data", [blank_pdf(), make_pdf()], ids=["scan", "text"])
def test_legacy_retry_prefers_native_pdf(client, failed_pdf, data):
    http, db, _ = client
    setup, calls = failed_pdf
    conversation, failed, row = setup(data, lambda _: {})
    events, _ = turn(http, conversation, None, retry_message_id=failed)
    assert events[-1][1]["status"] == "completed", events[-1]
    assert base64.b64encode(data).decode() in str(calls[-1][-1])
    saved = db.scalar(select(ChatMessage).where(ChatMessage.conversation_id == UUID(conversation),
        ChatMessage.sequence == 2))
    assert saved.attachment_manifest[str(row.id)]["input_mode"] == "native_pdf"
    assert [a.id for a in saved.attachments] == [row.id]


@pytest.mark.parametrize("mode", ["parsed_text", "native_pdf"])
def test_retry_preserves_original_frozen_pdf_mode(client, failed_pdf, mode):
    http, db, _ = client
    setup, calls = failed_pdf
    data = make_pdf()
    conversation, failed, row = setup(data, lambda a: {str(a.id): {"sha256": a.content_hash, "input_mode": mode}})
    events, _ = turn(http, conversation, None, retry_message_id=failed)
    assert events[-1][1]["status"] == "completed", events[-1]
    current = str(calls[-1][-1])
    assert (base64.b64encode(data).decode() in current) == (mode == "native_pdf")
    assert ("<user_attachment" in current) == (mode == "parsed_text")
    saved = db.scalar(select(ChatMessage).where(ChatMessage.conversation_id == UUID(conversation),
        ChatMessage.sequence == 2))
    assert saved.attachment_manifest[str(row.id)]["input_mode"] == mode
    assert saved.attachment_manifest[str(row.id)]["sha256"] == row.content_hash


def test_legacy_retry_without_etag_reads_and_meters_native_file(client, failed_pdf, monkeypatch):
    http, db, _ = client
    setup, calls = failed_pdf
    data = blank_pdf()
    conversation, failed, row = setup(data, lambda _: {})
    resource = db.get(WorkspaceFile, row.resource_file_id)
    resource.live_etag = None
    db.commit()
    target_key = row.object_key
    head = MemoryMount.head

    def head_without_etag(self, key):
        result = head(self, key)
        if key == target_key and result:
            result.pop("ETag")
        return result

    reserve = quotas.reserve_download
    requests = []

    def reserve_download(db, access, amount, target):
        requests.append((amount, target))
        return reserve(db, access, amount, target)

    monkeypatch.setattr(MemoryMount, "head", head_without_etag)
    monkeypatch.setattr(quotas, "reserve_download", reserve_download)
    events, _ = turn(http, conversation, None, retry_message_id=failed)
    assert events[-1][1]["status"] == "completed", events[-1]
    assert base64.b64encode(data).decode() in str(calls[-1][-1])
    assert requests == [(len(data), f"model_read:{resource.id}:1")]


@pytest.mark.parametrize("revoked", ["deleted", "lost_access", "changed_digest"])
def test_retry_still_rejects_unavailable_original_before_hold(client, failed_pdf, objects, revoked):
    http, db, _ = client
    setup, calls = failed_pdf
    conversation, failed, row = setup(blank_pdf(),
        lambda a: {str(a.id): {"sha256": a.content_hash, "input_mode": "native_pdf"}})
    if revoked == "deleted":
        assert http.delete(f"/chat/attachments/{row.id}").status_code == 204
    elif revoked == "lost_access":
        other = User(email="retry-outsider@example.test", name="其他账号")
        db.add(other)
        db.flush()
        db.get(WorkspaceFile, row.resource_file_id).owner_user_id = other.id
        db.commit()
    else:
        objects[row.object_key] = make_pdf()
    before = [entry.id for entry in db.scalars(select(CreditLedgerEntry)).all()]
    response = http.post(f"/conversations/{conversation}/messages", json={
        "request_id": str(uuid4()), "model_id": model_id(http), "retry_message_id": failed})
    assert response.status_code == (409 if revoked == "changed_digest" else 404), response.text
    assert not calls
    assert [entry.id for entry in db.scalars(select(CreditLedgerEntry)).all()] == before
