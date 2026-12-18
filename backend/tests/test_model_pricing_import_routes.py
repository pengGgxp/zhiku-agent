from decimal import Decimal
import hashlib
import json
from uuid import UUID

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.billing import model_pricing_import as importer
from app.infra.db import get_db
from app.models import CatalogModel, ModelConnection, SiteModelProvider
from app.payments.orders import RechargePackage

SOURCE = "source-v1"
FINGERPRINT = "package-v1"
REAL_REFERENCE = importer._reference


def fake_source():
    return {
        "provider-a": {"name": "Provider A", "models": {
            "model-a": {"name": "Model A", "modalities": {"input": ["text"], "output": ["text"]},
                         "limit": {"context": 8192, "output": 1024},
                         "cost": {"input": 0.3, "cache_read": 0, "output": 1.5}},
        }},
    }


def fake_reference(_db):
    return object(), Decimal("100"), {"id": "starter", "credits_per_yuan": "100"}, FINGERPRINT


@pytest.fixture
def admin_app(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    CatalogModel.__table__.create(engine)
    ModelConnection.__table__.create(engine)
    SiteModelProvider.__table__.create(engine)
    db = Session(engine)
    app = FastAPI()
    app.include_router(importer.router)
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[importer.site_admin] = lambda: object()
    monkeypatch.setattr(importer, "_reference", fake_reference)
    monkeypatch.setattr(importer, "_fetch", lambda refresh=False: (fake_source(), {
        "url": importer.SOURCE_URL, "version": SOURCE, "fetched_at": "2026-01-01T00:00:00+00:00",
        "cached": False, "stale": False, "age_seconds": 0, "error": None,
    }))
    with TestClient(app) as client:
        yield client, db, app
    db.close()
    engine.dispose()


def apply_new(client):
    return client.post("/site/admin/model-pricing/import/apply", json={
        "source_version": SOURCE, "reference_fingerprint": FINGERPRINT,
        "selections": [{"model_id": "provider-a:model-a", "action": "new", "allow_manual_override": False}],
    })


def test_preview_new_repeat_update_and_fingerprint_guard(admin_app, monkeypatch):
    client, db, _ = admin_app
    listed = client.get("/site/admin/model-pricing/import/models.dev")
    assert listed.status_code == 200
    assert listed.json()["models"][0]["model_id"] == "provider-a:model-a"
    preview = client.post("/site/admin/model-pricing/import/preview", json={"source_version": SOURCE})
    assert preview.status_code == 200
    item = preview.json()["items"][0]
    assert item["action"] == "new"
    assert item["prices"] == {"input": 0.3, "cache_read": 0, "output": 1.5}
    assert {p["unit_size"] for p in item["after"]["policies"]} == {1_000_000}
    assert [p["credits_per_unit"] for p in item["after"]["policies"]] == ["30", "0", "150"]
    assert preview.json()["reference"]["credits_per_cny"] == "100"

    applied = apply_new(client)
    assert applied.status_code == 200 and applied.json()["applied"][0]["action"] == "new"
    catalog = db.scalar(select(CatalogModel).where(CatalogModel.source_key == "provider-a:model-a"))
    assert catalog is not None

    repeat = client.post("/site/admin/model-pricing/import/preview", json={"source_version": SOURCE})
    repeat_item = repeat.json()["items"][0]
    assert repeat_item["action"] == "unchanged"
    assert repeat_item["catalog_model_id"] == str(catalog.id) and repeat_item["version"] == 1

    monkeypatch.setattr(importer, "_reference", lambda _db: (object(), Decimal("200"), {"id": "changed"}, "changed"))
    guarded = client.post("/site/admin/model-pricing/import/apply", json={
        "source_version": SOURCE, "reference_fingerprint": FINGERPRINT,
        "selections": [{"model_id": "provider-a:model-a", "action": "update", "catalog_model_id": str(catalog.id), "version": catalog.version}],
    })
    assert guarded.status_code == 409
    db.refresh(catalog)
    assert catalog.version == 1


def test_update_requires_version_and_succeeds_with_preview_identity(admin_app, monkeypatch):
    client, db, _ = admin_app
    created = apply_new(client).json()["applied"][0]
    row = db.get(CatalogModel, UUID(created["catalog_model_id"]))
    monkeypatch.setattr(importer, "_reference", fake_reference)
    missing = client.post("/site/admin/model-pricing/import/apply", json={
        "source_version": SOURCE, "reference_fingerprint": FINGERPRINT,
        "selections": [{"model_id": "provider-a:model-a", "action": "update"}],
    }).json()
    assert missing["skipped"][0]["reason"] == "version_conflict"
    updated = client.post("/site/admin/model-pricing/import/apply", json={
        "source_version": SOURCE, "reference_fingerprint": FINGERPRINT,
        "selections": [{"model_id": "provider-a:model-a", "action": "update", "catalog_model_id": str(row.id), "version": row.version}],
    })
    assert updated.status_code == 200 and updated.json()["applied"][0]["action"] == "updated"
    db.refresh(row)
    assert row.version == 2


def test_manual_price_warning_and_explicit_override(admin_app):
    client, db, _ = admin_app
    created = apply_new(client).json()["applied"][0]
    row = db.get(CatalogModel, UUID(created["catalog_model_id"]))
    prices = {**row.prices, "llm_input_tokens": {**row.prices["llm_input_tokens"], "credits_per_unit": "9"}}
    row.prices = prices
    db.commit()
    preview = client.post("/site/admin/model-pricing/import/preview", json={"source_version": SOURCE}).json()
    assert preview["items"][0]["warnings"] == ["manual_pricing"]
    skipped = client.post("/site/admin/model-pricing/import/apply", json={
        "source_version": SOURCE, "reference_fingerprint": FINGERPRINT,
        "selections": [{"model_id": "provider-a:model-a", "action": "update", "catalog_model_id": str(row.id), "version": row.version}],
    }).json()
    assert skipped["skipped"][0]["reason"] == "manual_pricing"
    applied = client.post("/site/admin/model-pricing/import/apply", json={
        "source_version": SOURCE, "reference_fingerprint": FINGERPRINT,
        "selections": [{"model_id": "provider-a:model-a", "action": "update", "catalog_model_id": str(row.id), "version": row.version, "allow_manual_override": True}],
    })
    assert applied.status_code == 200 and applied.json()["applied"][0]["action"] == "updated"


def test_import_keeps_independent_image_prices_and_cannot_replace_legacy_chat_sale(admin_app):
    client, db, _ = admin_app
    created = apply_new(client).json()["applied"][0]
    model = db.get(CatalogModel, UUID(created["catalog_model_id"]))
    image_price = {"unit": "images", "unit_size": 1, "credits_per_unit": "2", "enabled": True}
    model.capabilities = ["chat", "image_generation"]
    model.prices = {"image_generation": image_price,
                     "chat": {key.removeprefix("llm_"): value for key, value in model.prices.items()}}
    cost_prices = {"llm_input_tokens": {"unit": "tokens", "unit_size": 1000, "credits_per_unit": "0.1"}}
    model.cost_prices = cost_prices
    model.sales_multiplier = Decimal("1.25")
    db.commit()
    endpoint = "/site/admin/model-pricing/import"
    preview = client.post(f"{endpoint}/preview", json={"source_version": SOURCE}).json()["items"][0]
    assert preview["action"] == "unchanged" and "warnings" not in preview
    assert len(preview["before"]["policies"]) == 3
    payload = {"source_version": SOURCE, "reference_fingerprint": FINGERPRINT, "selections": [
        {"model_id": "provider-a:model-a", "action": "update", "catalog_model_id": str(model.id),
         "version": model.version, "allow_manual_override": True}]}
    assert client.post(f"{endpoint}/apply", json=payload).json()["applied"]
    db.refresh(model)
    assert model.prices["image_generation"] == image_price
    assert model.cost_prices == cost_prices and model.sales_multiplier == Decimal("1.25")
    connection = ModelConnection(name="legacy", base_url="https://example.invalid", encrypted_api_key="fixture")
    db.add(connection)
    db.flush()
    db.add(SiteModelProvider(connection_id=connection.id, model_id=model.id, key="legacy", name="legacy", model="old",
                             legacy_prices={"llm_input_tokens": {**model.prices["llm_input_tokens"], "credits_per_unit": "77"}}))
    db.commit()
    payload["selections"][0]["version"] = model.version
    result = client.post(f"{endpoint}/apply", json=payload).json()
    assert result["applied"] == [] and result["skipped"][0]["reason"] == "legacy_price_conflict"


def test_refresh_failure_is_rejected_without_write(admin_app, monkeypatch):
    client, db, _ = admin_app
    before = apply_new(client).json()["applied"][0]
    row = db.get(CatalogModel, UUID(before["catalog_model_id"]))
    monkeypatch.setattr(importer, "_fetch", lambda refresh=False: (_ for _ in ()).throw(HTTPException(503, "source down")))
    failed = client.post("/site/admin/model-pricing/import/apply", json={
        "source_version": SOURCE, "reference_fingerprint": FINGERPRINT,
        "selections": [{"model_id": "provider-a:model-a", "action": "update", "catalog_model_id": str(row.id), "version": row.version}],
    })
    assert failed.status_code == 503
    db.refresh(row)
    assert row.version == 1


def test_imported_price_is_stored_in_existing_catalog_shape(admin_app):
    client, db, _ = admin_app
    result = apply_new(client)
    assert result.status_code == 200
    row = db.scalar(select(CatalogModel).where(CatalogModel.source_key == "provider-a:model-a"))
    assert row.prices["llm_input_tokens"]["credits_per_unit"] == "30"
    assert row.prices["llm_cached_input_tokens"]["credits_per_unit"] == "0"
    assert row.source_metadata["imported_prices"] == row.prices
    assert row.source_metadata["cost_usd_per_1m"] == fake_source()["provider-a"]["models"]["model-a"]["cost"]


def test_stale_thousand_unit_preview_cannot_apply_new_model(admin_app, monkeypatch):
    client, db, _ = admin_app
    # 用实际套餐指纹算法验证旧版预览；新增模型没有可用于排除旧预览的模型版本。
    package = RechargePackage(id="starter", name="Starter", amount_fen=300, credits=100)
    monkeypatch.setattr(importer, "_reference", REAL_REFERENCE)
    monkeypatch.setattr(importer, "reference_package", lambda _: package)
    raw = json.dumps(importer.package_read(package), sort_keys=True, separators=(",", ":")).encode()
    old_fingerprint = hashlib.sha256(raw).hexdigest()
    root = "/site/admin/model-pricing/import"
    body = {"source_version": SOURCE, "reference_fingerprint": old_fingerprint}
    response = client.post(f"{root}/preview", json=body)
    assert response.status_code == 409
    selection = {"model_id": "provider-a:model-a", "action": "new"}
    response = client.post(f"{root}/apply", json={**body, "selections": [selection]})
    assert response.status_code == 409
    assert db.scalar(select(CatalogModel)) is None

    preview = client.post(f"{root}/preview", json={"source_version": SOURCE}).json()
    assert preview["reference"]["package"]["amount_fen"] == 300
    result = client.post(f"{root}/apply", json={**body, "selections": [selection],
                         "reference_fingerprint": preview["reference"]["fingerprint"]})
    assert result.status_code == 200 and result.json()["applied"]


def test_unrepresentable_import_shows_reason_and_cannot_apply(admin_app, monkeypatch):
    client, db, _ = admin_app
    body = fake_source()
    model = body["provider-a"]["models"]["model-a"]
    # 旧算法可按千 Token 表示，但不能按百万存入现有费率区间。
    model["cost"]["output"] = 21474836.471
    source = importer._fetch()[1]
    monkeypatch.setattr(importer, "_fetch", lambda **_: (body, source))
    url = "/site/admin/model-pricing/import/preview"
    preview = client.post(url, json={"source_version": SOURCE}).json()["items"][0]
    assert preview["reason"] == "precision_overflow" and preview["after"] is None
    applied = apply_new(client).json()
    assert applied["applied"] == [] and applied["skipped"][0]["reason"] == "precision_overflow"
    assert db.scalar(select(CatalogModel)) is None
