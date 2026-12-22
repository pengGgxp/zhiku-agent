import json
from decimal import Decimal
from uuid import UUID, uuid4

import httpx
import pytest
from pydantic import ValidationError

from app.model_catalog.capabilities import ImageConfig
from app.images.presets import catalog
from app.images import adapters as image_adapters
from test_image_adapters import encoded_image
from test_shared_providers import setup_site
from test_auth import register


def config(identifier="gpt-image-2.5", **patch):
    p = next(p for p in catalog() if p["id"] == identifier)
    size, quality = p["sizes"][0]["value"], p["qualities"][0]["value"]
    return {"generate": True, "protocol": p["protocols"][0], "preset_id": identifier,
        "preset_revision": p["revision"], "default_size": size, "default_quality": quality,
        "specs": [{"operation": "generate", "size": size, "quality": quality, "credits_per_image": 0}], **patch}


@pytest.mark.parametrize("p", catalog(), ids=lambda p: p["id"])
def test_all_catalog_combinations(p):
    for size in p["sizes"]:
        for quality in p["qualities"]:
            parsed = ImageConfig.model_validate(config(p["id"], default_size=size["value"], default_quality=quality["value"],
                specs=[{"operation": "generate", "size": size["value"], "quality": quality["value"], "credits_per_image": 0}]))
            assert parsed.default_for("generate") == (size["value"], quality["value"])


@pytest.mark.parametrize("patch", [
    {"protocol": "gemini"}, {"preset_revision": 999}, {"preset_id": "unknown"},
    {"max_references": 4, "preset_id": "gemini-2.5-flash-image"},
    {"specs": [{"operation": "generate", "size": "invalid", "quality": "high", "credits_per_image": 1}]},
])
def test_invalid_presets(patch):
    with pytest.raises(ValidationError):
        ImageConfig.model_validate(config(**patch))


def test_independent_defaults_and_old_custom_config():
    legacy = {"generate": True, "edit": True, "specs": [
        {"operation": op, "size": "1024x1024", "quality": "standard", "credits_per_image": "3.25"} for op in ("generate", "edit")]}
    parsed = ImageConfig.model_validate(legacy)
    assert parsed.preset_id is None
    assert parsed.default_for("edit") == ("1024x1024", "standard")
    assert parsed.specs[0].credits_per_image == Decimal("3.25")
    newer = config(edit=True, defaults={"edit": {"size": "1536x1024", "quality": "high"}})
    newer["specs"].append({"operation": "edit", "size": "1536x1024", "quality": "high", "credits_per_image": 9})
    parsed = ImageConfig.model_validate(newer)
    assert parsed.default_for("generate") == ("1024x1024", "low")
    assert parsed.default_for("edit") == ("1536x1024", "high")
    newer["defaults"]["edit"]["size"] = "1024x1536"
    with pytest.raises(ValidationError):
        ImageConfig.model_validate(newer)


def test_duplicate_specs_and_revision_without_preset():
    row = config()
    row["specs"].append(row["specs"][0].copy())
    with pytest.raises(ValidationError):
        ImageConfig.model_validate(row)
    assert ImageConfig.model_validate(config(specs=[{"operation": "generate", "size": "1024x1024", "quality": "low"}])).specs[0].credits_per_image is None
    with pytest.raises(ValidationError):
        ImageConfig.model_validate(config(preset_id=None))


def test_catalog_admin_only_and_returns_no_prices(accounts, monkeypatch):
    client, _, _ = setup_site(accounts, monkeypatch)
    path = "/site/admin/model-connections/image-presets"
    result = client.get(path)
    assert result.status_code == 200
    assert result.json() == catalog()
    assert "credits_per_image" not in result.text
    register(client, "reader@example.com")
    assert client.get(path).status_code == 403


def test_standard_settings_inherit_and_refresh_without_copy(accounts, monkeypatch):
    from test_model_connections import connection, model
    from app.models import SiteModelProvider
    from app.model_catalog.thinking import resolve_thinking
    from app.model_catalog.capabilities import effective_image_config

    client, db, _ = setup_site(accounts, monkeypatch)
    c = connection(client)
    route = "/site/admin/unified-models"
    thinking = {"kind": "effort", "adapter": "openai", "default_option_id": "low",
                "options": [{"id": x, "value": x, "label": x} for x in ("low", "high")]}
    image = config(specs=[{"operation": "generate", "size": "1024x1024", "quality": q} for q in ("low", "high")])
    result = client.post(route, json={"model_key": "combined-test", "name": "标准模型", "capabilities": ["chat", "image_generation"],
        "technical_parameters": {"thinking": thinking, "image_config": image},
        "prices": {"image_generation": {"unit": "images", "unit_size": 1, "credits_per_unit": "3"}}})
    assert result.status_code == 201, result.text
    data = result.json()
    line = {**model(c, "combined-test", model_id=data["id"], enabled=True), "image_config": None}
    saved = client.post(f"/site/admin/model-connections/{c['id']}/models", json={"connection_version": 1, "models": [line]})
    assert saved.status_code == 201, saved.text
    row = db.get(SiteModelProvider, UUID(saved.json()[0]["id"]))
    assert not row.image_config and resolve_thinking(row).select().value == "low"
    assert effective_image_config(row)["default_quality"] == "low"
    version = resolve_thinking(row).version
    response = client.put(route + "/" + data["id"], json={"version": data["version"], "technical_parameters": {
        "thinking": {**thinking, "default_option_id": "high"}, "image_config": {**image, "default_quality": "high"}}})
    assert response.status_code == 200, response.text
    db.expire_all()
    assert resolve_thinking(row).select().value == "high" and resolve_thinking(row).version != version
    assert not row.image_config and effective_image_config(row)["default_quality"] == "high"
    assert client.put("/site/admin/image-models", json={"version": 0, "generate_model_id": data["id"]}).status_code == 200
    quote = client.post("/site/admin/image-models/test-quote", json={"prompt": "测试默认图片规格"})
    assert quote.status_code == 200 and quote.json()["quality"] == "high", quote.text
    row.image_config = {**image, "specs": image["specs"][:1]}
    assert effective_image_config(row)["specs"][0]["quality"] == "low"
    assert len(effective_image_config(row)["specs"]) == 1


def test_admin_can_configure_and_quote_gemini_ratio_spec(accounts, monkeypatch):
    from test_model_connections import connection, model
    from app.images import tasks

    client, _, _ = setup_site(accounts, monkeypatch)
    c = connection(client)
    request = {"model_key": "gemini-3-pro-image", "name": "Gemini 图片", "capabilities": ["image_generation"],
        "prices": {"image_generation": {"unit": "spec", "specs": [
            {"key": "9:16:2K", "unit_size": 2, "credits_per_unit": "5.50"}]}}}
    created = client.post("/site/admin/unified-models", json=request)
    assert created.status_code == 201, created.text
    model_id = created.json()["id"]
    path = f"/site/admin/model-connections/{c['id']}/models"
    pair = {"size": "9:16", "quality": "2K"}
    image_config = config("gemini-3-pro-image", defaults={"generate": pair}, specs=[{"operation": "generate", **pair}])
    mapping = {**model(c, "gemini-3-pro-image", model_id=model_id, enabled=True), "supports_chat": False,
        "image_config": image_config}
    bad = {**mapping, "image_config": {**image_config, "protocol": "openai_images"}}
    assert client.post(path, json={"connection_version": 1, "models": [bad]}).status_code == 422
    saved = client.post(path, json={"connection_version": 1, "models": [mapping]})
    assert saved.status_code == 201, saved.text
    read = client.get(f"/site/admin/llm-providers/{saved.json()[0]['id']}").json()["image_config"]
    assert read["preset_id"] == "gemini-3-pro-image" and read["defaults"] == {"generate": pair}
    assert read["specs"][0]["credits_per_image"] is None
    assert client.put("/site/admin/image-models", json={"version": 0, "generate_model_id": model_id}).status_code == 200
    monkeypatch.setattr(tasks, "dispatch", lambda *_: pytest.fail("报价不应创建或派发图片任务"))
    quoted = client.post("/site/admin/image-models/test-quote", json={"prompt": "为手机壁纸生成图片"})
    assert quoted.status_code == 200, quoted.text
    assert quoted.json() == {"model_id": model_id, "model_name": "Gemini 图片", **pair, "credits_per_image": "2.75"}


@pytest.mark.parametrize("identifier,quality,omit", [
    ("gemini-2.5-flash-image", "native", True), ("gemini-3-pro-image", "4K", False),
    ("gemini-3.1-flash-image", "512", False),
])
def test_gemini_wire_resolution(monkeypatch, identifier, quality, omit):
    requests = []
    def respond(request):
        requests.append(json.loads(request.content))
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"inlineData": {"data": encoded_image()}}]}}]})
    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        monkeypatch.setattr(image_adapters.httpx, "stream", client.stream)
        image_adapters.generate({"model": identifier, "protocol": "gemini", "omit_resolution": omit,
            "base_url": "https://provider.example", "timeout": 10}, "hidden",
            {"prompt": "synthetic image", "count": 1, "size": "16:9", "quality": quality}, [])
    sent = requests[0]["generationConfig"]["imageConfig"]
    assert sent["aspectRatio"] == "16:9"
    assert ("imageSize" not in sent) if omit else sent["imageSize"] == quality


def test_save_conflict_task_defaults_and_price_snapshot(accounts, monkeypatch):
    from test_image_tasks import configure
    from app.models import SiteModelProvider, ImageTask, UserCreditAccount
    from sqlalchemy import select
    from app.model_catalog import providers as llm_providers
    from app.images import tasks as image_tasks
    image = config("gemini-2.5-flash-image")
    image["specs"][0].pop("credits_per_image")
    image["defaults"] = {"generate": {"size": "1:1", "quality": "native"}}
    client, db, identity = configure(accounts, monkeypatch, config=image, rate="6")
    row = db.scalar(select(SiteModelProvider))
    payload = {"name": row.name, "model": row.model, "connection_id": str(row.connection_id),
        "connection_version": 1, "version": row.version, "enabled": True, "supports_chat": False, "image_config": image}
    path = f"/site/admin/llm-providers/{row.id}"
    saved = client.put(path, json=payload)
    assert saved.status_code == 200, saved.text
    assert saved.json()["image_config"]["preset_id"] == "gemini-2.5-flash-image"
    assert client.put(path, json=payload).status_code == 409
    balance = db.get(UserCreditAccount, UUID(identity["user"]["id"])).balance
    result = client.post("/image-tasks", json={"prompt": "synthetic", "idempotency_key": str(uuid4())})
    assert result.status_code == 202, result.text
    task = db.get(ImageTask, UUID(result.json()["task_id"]))
    assert task.payload["quality"] == "native" and task.payload["size"] == "1:1"
    assert task.snapshot["candidates"][0]["omit_resolution"] is True
    def snapshot_price(task):
        return Decimal(task.snapshot["billing_context"]["prices"]["image_generation"]["sale_credits_per_unit"])
    assert snapshot_price(task) == 6
    row.catalog_model.sales_multiplier = Decimal("2.5")
    row.catalog_model.version += 1
    db.commit()
    db.refresh(task)
    assert snapshot_price(task) == 6
    assert client.post("/image-tasks", json={"prompt": "invalid", "size": "1024x1024", "idempotency_key": str(uuid4())}).status_code == 422
    db.expire_all()
    assert db.get(UserCreditAccount, UUID(identity["user"]["id"])).balance == balance - 6
