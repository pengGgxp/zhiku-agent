"""Disposable image UI acceptance server; no external generation or storage."""
import io
import json
import os
import secrets
import time
from contextlib import asynccontextmanager
from threading import Lock, Thread

import chat_attachment_preview as fixture
from app.files import shared as shared_resources, downloads as storage_downloads, workspace as workspace_files
from app.images import adapters as image_adapters, tasks as image_tasks
from app.infra.config import get_settings
from app.model_catalog.providers import _encrypt_api_key
from app.models import ImageModelSettings, ModelConnection
from PIL import Image
from app.model_runtime.client import LLMUsage, ToolCall, ToolResponse
from fastapi.responses import Response
from test_cloud_computer_mount import MemoryMount

os.environ["FRONTEND_URL"] = os.environ.get("IMAGE_PREVIEW_FRONTEND_URL", "http://127.0.0.1:3113")
get_settings.cache_clear()

if __name__ == "__main__":
    for middleware in fixture.main.app.user_middleware:
        if middleware.cls.__name__ == "CORSMiddleware":
            middleware.kwargs["allow_origins"].append(os.environ["FRONTEND_URL"])
    fixture.Base.metadata.create_all(fixture.engine)
    objects = {}
    delivery_failure = [False]
    def put(stream, key, *_):
        if delivery_failure[0]:
            delivery_failure[0] = False
            raise OSError("synthetic storage failure")
        objects[key] = stream.read()
    workspace_files.upload_fileobj = put
    from app.infra import storage as fixture_storage
    fixture_storage.upload_fileobj = put
    fixture_storage.delete_object = lambda key: objects.pop(key, None)
    storage_downloads.download_range_fileobj = lambda key, start, end: io.BytesIO(objects[key][start:end + 1])
    storage = MemoryMount()
    storage.objects = objects
    from app.files import cache, preview_access
    cache.download_range_fileobj = storage.download_range
    preview_access.current_storage = lambda _db: storage
    shared_resources.backend = lambda _db: storage
    from urllib.parse import quote
    api_url = os.environ.get("IMAGE_PREVIEW_API_URL", "http://127.0.0.1:8128")
    storage.read_url = lambda key, **_: f"{api_url}/__fixture/object/{quote(key, safe='/')}"
    @fixture.main.app.get("/__fixture/object/{key:path}")
    def object_fixture(key: str):
        return Response(objects[key], media_type="image/png", headers={"ETag": storage.head(key)["ETag"]})
    class ImageProvider(fixture.Provider):
        def stream_with_tools(self, messages, tools, **kwargs):
            usage = LLMUsage(100, 20, 120)
            request = str(next(m["content"] for m in reversed(messages) if m["role"] == "user"))
            if messages[-1]["role"] != "tool":
                call = ToolCall("image-ui", "generate_image", {"prompt": "合成蓝色方块"})
                if "建议测试" in request:
                    call = ToolCall("draft", "suggest_workbench_draft", {"text": "云海上的山峰"})
                elif "作品测试" in request:
                    call = ToolCall("work", "edit_image_work_prompt", {"text": "已更新的山峰"})
                elif "四张海报" in request:
                    call = ToolCall("posters", "generate_image", {"prompt": "四张海报", "count": 4})
                elif "接手" in request:
                    call = ToolCall("history", "inspect_image_studio", {})
                yield "complete", ToolResponse(content=None, tool_calls=[call], usage=usage)
            else:
                result = json.loads(messages[-1]["content"])
                if "items" in result or len(result.get("files", [])) == 4:
                    file = result["items"][0]["files"][0] if "items" in result else result["files"][1]
                    call = ToolCall("edit", "edit_image", {"prompt": "接手修改" if "items" in result else "换成蓝色背景",
                        "references": [{"id": file["id"], "version": file["version"]}]})
                    yield "complete", ToolResponse(content=None, tool_calls=[call], usage=usage)
                    return
                text = result.get("error") or result.get("summary") or f"图片已生成并保存，共 {len(result['files'])} 张。"
                yield "delta", {"text": text}
                yield "complete", ToolResponse(content=text, tool_calls=[], usage=usage)
            self.last_usage = usage
    fixture.conversations.OpenAICompatibleChatProvider = lambda **_: ImageProvider()
    @asynccontextmanager
    async def lifespan(_):
        yield
    fixture.main.app.router.lifespan_context = lifespan
    def generate(snapshot, secret, payload, references):
        time.sleep(3)
        if payload["prompt"] == "synthetic-uncertain":
            raise image_adapters.ImageUncertain("synthetic response lost", "synthetic-uncertain-request")
        if payload["prompt"] == "synthetic-save-failure":
            delivery_failure[0] = True
        images = []
        for color in ["#2878b5", "#da9541", "#767abc", "#137f69"][:payload["count"]]:
            stream = io.BytesIO()
            Image.new("RGB", (640, 480), color).save(stream, "PNG")
            images.append((stream.getvalue(), "image/png"))
        return images, "synthetic-ui", {"images": len(images)}
    image_adapters.generate = generate
    submitted, dispatch_lock = set(), Lock()
    def dispatch(identifier):
        with dispatch_lock:
            if str(identifier) in submitted:
                return
            submitted.add(str(identifier))
        def run():
            try:
                image_tasks.run(identifier)
            finally:
                with dispatch_lock:
                    submitted.discard(str(identifier))
        Thread(target=run, daemon=True).start()
    image_tasks.dispatch = dispatch
    # One outer execution slot; inline Agent images must not queue a child here.
    from concurrent.futures import ThreadPoolExecutor
    from app import tasks
    from app.conversations import jobs as conversation_jobs
    executor = ThreadPoolExecutor(max_workers=1)
    conversation_jobs.dispatch = lambda identifier: executor.submit(
        conversation_jobs.run, identifier, factory=fixture.SessionLocal)
    tasks.name_conversation.delay = lambda *_: None
    with fixture.SessionLocal() as db:
        from app.models import CatalogModel, ImageModelOption
        http = fixture.TestClient(fixture.main.app)
        user = fixture.authenticate(http, db)
        user.is_site_admin = True
        user.email_verified_at = fixture.auth.now()
        fixture.configured_model(db, user.id)
        for connection in db.query(ModelConnection):
            connection.encrypted_api_key = _encrypt_api_key("synthetic-only")
        connection = ModelConnection(name="图片验收供应商", base_url="https://synthetic.invalid/v1", encrypted_api_key=_encrypt_api_key("synthetic-only"), website_url="https://example.com")
        db.add(connection); db.flush()
        model = fixture.SiteModelProvider(key=secrets.token_hex(10), name="图片验收模型", model="synthetic-image", connection_id=connection.id, enabled=True,
            supports_chat=False, catalog_model=CatalogModel(name="图片验收模型", capabilities=["image_generation", "image_edit"],
                prices={key: {"unit": "images", "unit_size": 1, "credits_per_unit": "0.25", "enabled": True}
                        for key in ("image_generation", "image_edit")}),
            image_config={"protocol": "openai_images", "generate": True, "edit": True, "max_count": 4, "max_references": 1,
            "default_size": "1024x1024", "default_quality": "standard"})
        db.add(model); db.flush()
        for operation in ("generate", "edit"):
            db.add(ImageModelOption(operation=operation, model_id=model.model_id))
        db.add(ImageModelSettings(id=1, generate_model_id=model.model_id, edit_model_id=model.model_id, version=1)); db.commit()
        cookie = http.cookies.get(fixture.auth.COOKIE)
        model_id = str(model.model_id)
    @fixture.main.app.get("/__fixture/session")
    def session_fixture():
        return {"cookie": cookie, "model_id": model_id}
    fixture.uvicorn.run(fixture.main.app, host=os.environ.get("IMAGE_PREVIEW_HOST", "127.0.0.1"),
        port=int(os.environ.get("IMAGE_PREVIEW_PORT", "8128")), log_level="warning")
