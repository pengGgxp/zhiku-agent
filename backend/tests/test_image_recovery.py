"""使用合成附件和回环 HTTP 服务验证发送副本及恢复。"""
import base64
import hashlib
import json
from io import BytesIO
from uuid import UUID

from docx import Document
from PIL import Image, ImageDraw
import pytest
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from app.conversations import attachments, execution
from app.conversations.image_projection import ImageBudget
from app.files.image_reading import model_image_message, read_image
from app.model_runtime import sampling
from app.model_runtime.client import ChatProviderConfig, OpenAICompatibleChatProvider, ToolResponse, LLMUsage
from app.models import BillingSnapshot, ChatAttachment, SiteModelProvider, ModelConnection, ChatMessage, WorkspaceFile
from test_auth import accounts, register
from auth_helpers import model_id
from test_chat_attachments import PNG, objects, upload
from test_conversation_streaming import upstream, sse
from test_conversations import client, create, turn
from test_extensions import access_for


def synthetic(size, fmt):
    buffer = BytesIO()
    with Image.new("RGB", size, "white") as image:
        draw = ImageDraw.Draw(image)
        for y in range(0, size[1], 40):
            draw.text((10, y), f"row {y}", fill="black", font_size=25)
        image.save(buffer, fmt)
    return buffer.getvalue()


def sizes(payload):
    return [Image.open(BytesIO(base64.b64decode(part["image_url"]["url"].split(",")[1]))).size
            for part in attachments.media_parts(payload["messages"]) if part["type"] == "image_url"]


def test_resize_and_budget():
    budget = ImageBudget()
    raw = synthetic((3200, 2400), "PNG")
    parts = budget.project(raw, "image/png", None)
    assert sizes({"messages": [{"content": parts}]}) == [(2048, 1536)]
    assert ImageBudget(100).project(raw, "image/png", None) == []


def success(handler, text="ok"):
    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream")
    handler.end_headers()
    sse(handler, {"choices": [{"delta": {"content": text}, "finish_reason": "stop"}]})
    sse(handler, {"choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 2}})


def test_wire_projection(client, objects, monkeypatch):
    http, db, _ = client
    doc = Document()
    doc.add_paragraph("docx sample")
    buffer = BytesIO()
    doc.save(buffer)
    data = [("tall.png", synthetic((1440, 22905), "PNG")), ("long.jpg", synthetic((1280, 6448), "JPEG")),
            ("small.png", PNG), ("note.txt", b"text sample"), ("file.docx", buffer.getvalue())]
    rows = [db.get(ChatAttachment, UUID(upload(http, name, raw).json()["id"])) for name, raw in data]
    seen = []

    def respond(handler, payload):
        seen.append((int(handler.headers["Content-Length"]), sizes(payload)))
        success(handler)

    def original(self, raw, mime, check):
        return self.consume([(raw, mime, *Image.open(BytesIO(raw)).size)])

    with upstream(respond) as url:
        provider = OpenAICompatibleChatProvider(config=ChatProviderConfig(url, "test", "vision", supports_images=True))
        provider.resource_context = sessionmaker(bind=db.get_bind()), access_for(http, db)
        for selected, length in [([], 0), (rows[:1], 0), (rows[1:2], 0), (rows[2:3], 0), (rows, 0), (rows, 30)]:
            messages = [{"role": "user", "content": attachments.user_content("read", selected)}]
            messages += [{"role": "assistant", "content": "ok"}, {"role": "user", "content": "继续"}] * length
            with monkeypatch.context() as patch:
                patch.setattr(ImageBudget, "project", original)
                list(provider.stream_with_tools(messages, []))
            if length:
                messages[0] = attachments.project_historical_media(db, access_for(http, db), messages[0])
            list(provider.stream_with_tools(messages, []))
            print(seen[-2:])
            dims = seen[-1][1]
            assert all(max(pair) <= 2048 for pair in dims)
            assert sum(w*h for w, h in dims) <= 18_000_000
            if length:
                assert not dims
            elif len(selected) == 5:
                assert len(dims) == 3 and dims[-1] == (1, 1)
        with Image.open(BytesIO(data[0][1])) as source:
            crop = BytesIO()
            source.crop((0, 8000, 720, 8400)).save(crop, "PNG")
        raw = crop.getvalue()
        resource = upload(http, "detail.png", raw).json()["resource_id"]
        detail = read_image({"path": "detail.png"}, config=provider.config, local_loader=lambda path: (raw, {
            "size_bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(), "resource_id": resource}))
        list(provider.stream_with_tools([model_image_message([detail])], []))
        print("read_image", seen[-1])
        assert seen[-1][1] == [(720, 400)]
    assert seen[2][1] == [(1440, 22905)] and seen[4][1] == [(1280, 6448)]
    assert seen[7][1] == [(1, 1)]


@pytest.mark.parametrize("status,code,expected", [
    (400, "invalid_image_size", []), (200, "image_too_large", []),
    (400, "invalid_request_error", [(1, 1)]), (429, "image_too_large", [(1, 1)]),
    (200, None, [(1, 1)]),
])
def test_rejection(client, objects, status, code, expected):
    http, db, _ = client
    row = db.get(ChatAttachment, UUID(upload(http, "small.png", PNG).json()["id"]))
    messages = [{"role": "user", "content": attachments.user_content("read", [row])}]
    seen = []

    def respond(handler, payload):
        seen.append(payload)
        if len(seen) > 1:
            return success(handler)
        handler.send_response(status)
        handler.send_header("Content-Type", "text/event-stream")
        handler.end_headers()
        error = {"error": {"code": code, "message": "secret signed link"}}
        if status != 200:
            handler.wfile.write(json.dumps(error).encode())
        elif code:
            sse(handler, error)

    with upstream(respond) as url:
        provider = OpenAICompatibleChatProvider(config=ChatProviderConfig(url, "test", "vision", supports_images=True))
        provider.resource_context = sessionmaker(bind=db.get_bind()), access_for(http, db)
        sampling.sample(lambda _: list(provider.stream_with_tools(messages, [])), lambda: None, lambda _: None,
                        provider=provider, wait_for=lambda _, check: check())
    assert [sizes(payload) for payload in seen] == [[(1, 1)], expected]
    if not expected:
        assert "未直接提供" in str(seen[-1]) and str(row.resource_file_id) in str(seen[-1])
    assert not any(s in str(provider.sampling_diagnostic) for s in ("secret", "small.png", "base64"))


def test_continue_after_failed_history(client, objects, monkeypatch):
    http, db, _ = client
    selected = db.scalar(select(SiteModelProvider).where(SiteModelProvider.model_id == UUID(model_id(http))))
    selected.supports_images = True
    db.commit()
    seen = []

    class Model:
        def __init__(self, config):
            self.config = config

        def complete_with_tools(self, messages, *_args, **_kwargs):
            projected = attachments.model_messages(messages, self.config, self.resource_context)
            seen.append(sizes({"messages": projected}))
            if len(seen) <= 6:
                raise sampling.upstream_error({}, status=400)
            if seen[-1]:
                raise sampling.upstream_error({"code": "invalid_image"}, status=400)
            self.last_usage = LLMUsage(prompt_tokens=100, completion_tokens=10)
            return ToolResponse("已处理", [], self.last_usage)

    monkeypatch.setattr(execution, "OpenAICompatibleChatProvider", Model)
    monkeypatch.setattr(sampling, "wait", lambda _, check: check())
    identifier = create(http)["id"]
    item = upload(http, "small.png", PNG).json()
    failed, _ = turn(http, identifier, "read", attachment_ids=[item["id"]])
    assert failed[-1][1]["status"] == "failed"
    for expected in (1, 1):
        assert http.get(f"/conversations/{identifier}").status_code == 200
        events, payload = turn(http, identifier, "继续")
        assert events[-1][1]["status"] == "completed", events[-1]
        snapshots = db.scalars(select(BillingSnapshot).where(BillingSnapshot.request_id == UUID(payload["request_id"])))
        calls = [row.context["call_usage"] for row in snapshots if row.context.get("call_usage")]
        assert len(calls) == expected
        assert sum(not call.get("retry_failure") for call in calls) == 1
    assert seen == [[(1, 1)]] * 6 + [[], []]


def test_branch_requires_owner_and_completed_answer(accounts, objects):
    (owner, outsider, _), db = accounts
    register(owner)
    register(outsider, "outsider@example.com")
    source = create(owner)["id"]
    item = upload(owner, "legacy.png", PNG).json()
    row = db.get(ChatAttachment, UUID(item["id"]))
    question = ChatMessage(conversation_id=UUID(source), sequence=0, role="user", content="旧消息", attachments=[row])
    answer = ChatMessage(conversation_id=UUID(source), sequence=1, role="assistant", status="failed", content="回答")
    db.add_all([question, answer])
    db.commit()
    path = f"/conversations/{source}/messages/{answer.id}/branch"
    assert owner.post(path).status_code == 409
    answer.status = "completed"
    db.commit()
    assert outsider.post(path).status_code in (403, 404)
    assert not question.attachment_manifest
    projected = attachments.project_historical_media(db, access_for(owner, db),
        {"content": attachments.historical_user_content(question)})
    assert item["resource_id"] in str(projected) and "chat_image" not in str(projected)
    db.get(WorkspaceFile, row.resource_file_id).owner_user_id = access_for(outsider, db).user_id
    db.commit()
    branch = owner.post(path).json()["id"]
    assert not owner.get(f"/conversations/{branch}").json()["messages"][0]["attachments"]


def test_branch_and_compact_wire(client, objects, monkeypatch):
    from test_conversation_streaming import compact

    http, db, _ = client
    selected = db.scalar(select(SiteModelProvider).where(SiteModelProvider.model_id == UUID(model_id(http))))
    selected.supports_images = True
    selected.context_capacity = 64000
    captured = []

    def respond(handler, payload):
        captured.append((int(handler.headers["Content-Length"]), sizes(payload), str(payload)))
        success(handler, "这是合成的分析记录。" * 120 if len(captured) == 1 else "ok")

    with upstream(respond) as url:
        db.get(ModelConnection, selected.connection_id).base_url = url
        db.commit()
        monkeypatch.setattr(execution, "OpenAICompatibleChatProvider", OpenAICompatibleChatProvider)
        image = upload(http, "tall.png", synthetic((1440, 22905), "PNG")).json()
        source = create(http)["id"]
        first, _ = turn(http, source, "分析图片", attachment_ids=[image["id"]])
        assert first[-1][1]["status"] == "completed", (first[-1][1].get("error_detail"), len(captured))
        answer = first[-1][1]["id"]
        assert turn(http, source, "继续")[0][-1][1]["status"] == "completed"
        assert http.get(f"/conversations/{source}").status_code == 200
        assert turn(http, source, "刷新后继续")[0][-1][1]["status"] == "completed"
        result = compact(http, source, str(selected.model_id))
        assert result[-1][1]["status"] == "completed", result[-1]
        assert turn(http, source, "整理后继续")[0][-1][1]["status"] == "completed"
        print([(size, dims) for size, dims, _ in captured])
        assert len(captured) == 5 and len(captured[0][1]) == 1
        assert all(not dims and image["resource_id"] in text for _, dims, text in captured[1:])
        path = f"/conversations/{source}/messages/{answer}/branch"
        balance = http.get("/usage").json()["balance"]
        created = http.post(path)
        assert created.status_code == 201, created.text
        assert len(captured) == 5 and http.get("/usage").json()["balance"] == balance
        branch = created.json()["id"]
        copied = http.get(f"/conversations/{branch}").json()["messages"]
        assert len(copied) == 2 and copied[0]["attachments"][0]["id"] == image["id"]
        row = db.get(ChatMessage, UUID(copied[1]["id"]))
        assert not row.request_id and not row.encrypted_continuation and not row.tool_events
        assert turn(http, branch, "分支继续")[0][-1][1]["status"] == "completed"
        assert not captured[-1][1] and image["resource_id"] in captured[-1][2]
        assert "分支继续" not in http.get(f"/conversations/{source}").text
        assert http.delete(f"/chat/attachments/{image['id']}").status_code == 204
        assert turn(http, branch, "删除后继续")[0][-1][1]["status"] == "completed"
        assert image["resource_id"] not in captured[-1][2] and not captured[-1][1]
        other = http.post(path).json()["id"]
        assert not http.get(f"/conversations/{other}").json()["messages"][0]["attachments"]
