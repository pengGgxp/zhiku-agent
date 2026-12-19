from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from decimal import Decimal
from threading import Barrier
from uuid import UUID, uuid4

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import Session

from app.billing import model_pricing, model_pricing_import as importer, unified_models
from app.infra.db import get_db
from app.models import CatalogModel, CatalogModelSource, ModelBillingSettings, ModelConnection, SiteAuditEvent, SiteModelProvider, User

ROOT = "/site/admin/model-pricing/import"
MODELS = "/site/admin/unified-models"
OFFICIAL = "openai:fixture-model"
ALIAS = "router:openai/fixture-model"


def model(name, **changes):
    return {"name": name, "modalities": {"input": ["text", "image"], "output": ["text"]},
            "limit": {"context": 8192, "input": 4096, "output": 1024},
            "tool_call": True, "reasoning": False,
            "cost": {"input": "0.3", "output": "1.5", "cache_read": 0, "cache_write": "0.5"}, **changes}


@pytest.fixture
def api(monkeypatch, tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'catalog.db'}")
    for table in (User, CatalogModel, CatalogModelSource, ModelConnection, SiteModelProvider, ModelBillingSettings, SiteAuditEvent):
        table.__table__.create(engine)
    with Session(engine) as db:
        db.add(ModelBillingSettings(id=1, enabled=False, template={}, version=0))
        db.commit()
    body = {"openai": {"models": {"fixture-model": model("Beta"), "alpha": model("Alpha")}},
            "router": {"name": "Router Example", "models": {"openai/fixture-model": model("Alias Searchable"),
                          "fixture-model": model("Gamma"), "other": model("Delta", type="embedding")}}}
    app = FastAPI()
    app.include_router(importer.router)
    app.include_router(unified_models.router)
    app.include_router(model_pricing.router)

    def test_db():
        with Session(engine) as db:
            yield db

    app.dependency_overrides[get_db] = test_db
    app.dependency_overrides[importer.site_admin] = lambda: None
    monkeypatch.setattr(importer, "_reference", lambda _: (None, Decimal(100), {"id": "reference"}, "rate-v1"))
    monkeypatch.setattr(importer, "_fetch", lambda **_: (body, {
        "url": importer.SOURCE_URL, "version": importer._digest(body), "fetched_at": "2026-01-01T00:00:00+00:00",
        "cached": False, "stale": False, "age_seconds": 0, "error": None,
    }))
    with TestClient(app) as client:
        yield client, engine, body
    engine.dispose()


def preview(client, source=OFFICIAL, **fields):
    response = client.post(f"{ROOT}/preview", json={"source_key": source, **fields})
    assert response.status_code == 200, response.text
    return response.json()


def apply(client, result, *, parameters=True, prices=True, **fields):
    return client.post(f"{ROOT}/apply", json={"source_key": result["item"]["source_key"],
        "preview_token": result["preview_token"], "apply_parameters": parameters, "apply_prices": prices, **fields})


def test_directory_matches_alias_and_groups_before_pagination_without_package(api, monkeypatch):
    client, _, _ = api
    monkeypatch.setattr(importer, "_reference", lambda _: (_ for _ in ()).throw(HTTPException(503)))
    first = client.get(f"{ROOT}/models.dev", params={"limit": 1}).json()
    second = client.get(f"{ROOT}/models.dev", params={"limit": 1, "offset": 1}).json()
    search = client.get(f"{ROOT}/models.dev", params={"q": "Alias Searchable"}).json()
    assert first["total"] == second["total"] == 4
    assert [first["items"][0]["name"], second["items"][0]["name"]] == ["Alpha", "Beta"]
    assert search["items"][0]["source_key"] == OFFICIAL
    assert [entry["source_key"] for entry in search["items"][0]["sources"]] == [OFFICIAL, ALIAS]
    assert search["total"] == 1
    assert client.get(f"{ROOT}/models.dev", params={"limit": 1000}).status_code == 422
    assert client.post(f"{ROOT}/preview", json={"model_ids": [OFFICIAL]}).status_code == 422
    assert client.post(f"{ROOT}/apply", json={"selections": []}).status_code == 422


def test_directory_filters_provider_and_explicit_capabilities_before_counting(api):
    client, _, body = api
    body["router"]["models"]["unknown"] = {"name": "An unknown model", "cost": {"input": "0.100", "output": "0.200"}}
    supplier = client.get(f"{ROOT}/models.dev", params={"provider": "Router example", "capability": "chat"}).json()
    assert supplier["total"] == 2
    assert supplier["items"][0]["source_key"] == ALIAS
    assert [source["source_key"] for source in supplier["items"][0]["sources"]] == [ALIAS, OFFICIAL]
    assert client.get(f"{ROOT}/models.dev", params={"provider": "OpenAI", "capability": "embedding"}).json()["total"] == 0
    embedding = client.get(f"{ROOT}/models.dev", params={"capability": "embedding"}).json()
    assert embedding["total"] == 1 and embedding["items"][0]["source_key"] == "router:other"
    unknown = client.get(f"{ROOT}/models.dev", params={"q": "unknown"}).json()["items"][0]
    assert unknown["capabilities"] == [] and unknown["prices"] == {"input": "0.100", "output": "0.200"}
    assert client.get(f"{ROOT}/models.dev", params={"q": "unknown", "capability": "chat"}).json()["total"] == 0


def test_trusted_sources_share_model_and_price_and_replay_is_stale(api):
    client, engine, _ = api
    result = preview(client)
    assert result["resolution"] == "new"
    saved = apply(client, result)
    assert saved.status_code == 200, saved.text
    standard = saved.json()["model"]
    assert standard["model_key"] == "openai/fixture-model"
    assert standard["prices"]["chat"]["cache_creation_input_tokens"]["credits_per_unit"] == "50"
    assert standard["prices"]["chat"]["cached_input_tokens"]["credits_per_unit"] == "0"
    assert {price["unit_size"] for price in standard["prices"]["chat"].values()} == {1_000_000}
    assert apply(client, result).json()["detail"]["code"] == "stale_preview"
    second = preview(client, ALIAS)
    assert second["resolution"] == "existing" and second["model"]["id"] == standard["id"]
    response = apply(client, second, parameters=False, prices=False)
    assert response.json()["action"] == "linked", response.text
    assert response.json()["model"]["prices"] == standard["prices"]
    assert {source["source_key"] for source in response.json()["model"]["sources"]} == {OFFICIAL, ALIAS}
    for query in ("Alias Searchable", "Beta"):
        assert client.get(f"{ROOT}/models.dev", params={"q": query}).json()["items"][0]["catalog_model_id"] == standard["id"]
    with Session(engine) as db:
        assert db.scalar(select(func.count()).select_from(CatalogModel)) == 1
        assert db.scalar(select(func.count()).select_from(CatalogModelSource)) == 2


def test_manual_only_fields_and_price_intent_protected(api):
    client, engine, body = api
    original = apply(client, preview(client)).json()["model"]
    identifier = original["id"]
    edited = client.put(f"{MODELS}/{identifier}", json={"version": original["version"], "name": "我的名字",
        "technical_parameters": {"max_input_tokens": 3072, "supports_tools": None}}).json()
    with Session(engine) as db:
        stored = db.get(CatalogModel, UUID(identifier))
        stored.prices = {key: {**value, "credits_per_unit": "9"} if key == "llm_input_tokens" else value
                         for key, value in stored.prices.items() if key != "llm_cache_creation_input_tokens"}
        stored.cost_prices = {"llm_cache_creation_1h_input_tokens": {
            "unit": "tokens", "unit_size": 1_000_000, "credits_per_unit": "0"}}
        stored.sales_multiplier = Decimal("1.25")
        db.commit()
    changed = body["openai"]["models"]["fixture-model"]
    changed["limit"]["input"] = 3500
    changed["limit"]["output"] = 1200
    changed["cost"]["input"] = "0.4"
    changed["cost"]["output"] = "2"
    update = preview(client, catalog_model_id=identifier)
    assert update["parameters"]["manual_fields"] == ["max_input_tokens", "supports_tools"]
    assert update["pricing"]["manual_fields"] == ["cache_creation_input_tokens", "input_tokens"]
    assert update["model"]["version"] == edited["version"]
    changed_parameters = apply(client, update, prices=False, catalog_model_id=identifier).json()["model"]
    assert changed_parameters["name"] == "我的名字"
    assert changed_parameters["technical_parameters"]["max_input_tokens"] == 3072
    assert changed_parameters["technical_parameters"]["supports_tools"] is None
    assert changed_parameters["technical_parameters"]["max_output_tokens"] == 1200
    assert changed_parameters["prices"]["chat"]["output_tokens"]["credits_per_unit"] == "150"
    changed_prices = apply(client, preview(client), parameters=False).json()["model"]
    assert changed_prices["technical_parameters"] == changed_parameters["technical_parameters"]
    assert changed_prices["prices"]["chat"]["input_tokens"]["credits_per_unit"] == "9"
    assert changed_prices["prices"]["chat"]["output_tokens"]["credits_per_unit"] == "200"
    assert "cache_creation_input_tokens" not in changed_prices["prices"]["chat"]
    assert changed_prices["cost_prices"]["chat"]["cache_creation_1h_input_tokens"]["credits_per_unit"] == "0"
    assert changed_prices["sales_multiplier"] == "1.25"
    override = apply(client, preview(client), allow_manual_parameters=True, allow_manual_prices=True).json()["model"]
    assert override["technical_parameters"]["max_input_tokens"] == 3500
    assert override["prices"]["chat"]["input_tokens"]["credits_per_unit"] == "40"
    assert apply(client, preview(client)).json()["action"] == "unchanged"


def test_ambiguous_name_and_untrusted_id_need_confirmation(api):
    client, _, _ = api
    manual = client.post(MODELS, json={"name": "Beta", "model_key": "my-beta"}).json()
    result = preview(client)
    assert result["resolution"] == "ambiguous" and result["candidates"][0]["id"] == manual["id"]
    assert apply(client, result).json()["detail"]["code"] == "identity_conflict"
    result = preview(client, catalog_model_id=manual["id"])
    attached = apply(client, result, parameters=False, prices=True, catalog_model_id=manual["id"]).json()["model"]
    assert attached["id"] == manual["id"] and attached["model_key"] == "my-beta"
    assert attached["capabilities"] == [] and attached["technical_parameters"] == {}
    assert "chat" in attached["prices"]
    manual_update = client.put(f"{MODELS}/{manual['id']}", json={"version": attached["version"], "capabilities": ["chat"]})
    assert manual_update.status_code == 200, manual_update.text
    # 同一裸 ID 没有可信规范前缀，仍需确认而不能自动接入已有模型。
    assert preview(client, "router:fixture-model")["resolution"] == "ambiguous"
    explicit = preview(client, "router:fixture-model", model_key="router/confirmed-distinct")
    distinct = apply(client, explicit, model_key="router/confirmed-distinct").json()["model"]
    assert distinct["id"] != manual["id"]


def test_unknown_capability_and_invalid_price_still_allow_independent_parameters(api):
    client, _, body = api
    entry = preview(client, "router:other")
    assert entry["pricing"]["issues"] == {"chat": "unsupported_chat"}
    assert apply(client, entry).json()["detail"]["code"] == "price_unavailable"
    result = apply(client, entry, prices=False).json()["model"]
    assert result["capabilities"] == ["embedding"] and result["prices"] == {}
    assert "supports_structured_output" not in result["technical_parameters"]
    body["openai"]["models"]["fixture-model"]["cost"]["output"] = "0.300000000000000001"
    entry = preview(client)
    assert entry["pricing"]["issues"]["output_tokens"] == "precision_overflow"
    assert apply(client, entry, prices=False).status_code == 200


def test_public_extra_charges_do_not_hide_base_price_and_can_be_added_after_parameters(api):
    client, _, body = api
    cost = {"input": 0, "output": "1.25", "cache_read": 0, "cache_write": "0.375", "reasoning": "0.82",
            "input_audio": "2", "output_audio": "4", "tiers": []}
    body["openai"]["models"]["fixture-model"]["cost"] = cost
    entry = preview(client)
    assert entry["item"]["prices"] == cost
    assert entry["pricing"]["available"]
    assert entry["pricing"]["issues"] == dict.fromkeys(["reasoning", "input_audio", "output_audio"], "unsupported_cost_dimension")
    parameters_only = apply(client, entry, prices=False).json()["model"]
    assert parameters_only["prices"] == {} and parameters_only["technical_parameters"]["context_window"] == 8192
    identifier = parameters_only["id"]
    update = client.post(f"{ROOT}/preview", json={"catalog_model_id": identifier}).json()
    assert update["model"]["id"] == identifier and update["pricing"]["available"]
    response = apply(client, update, parameters=False, catalog_model_id=identifier)
    assert response.status_code == 200, response.text
    saved = client.get(f"{MODELS}/{identifier}").json()
    assert saved["technical_parameters"] == parameters_only["technical_parameters"]
    assert saved["capabilities"] == ["chat"] and saved["cost_prices"] == {}
    assert {key: (value["credits_per_unit"], value["unit_size"]) for key, value in saved["prices"]["chat"].items()} == {
        "input_tokens": ("0", 1_000_000), "output_tokens": ("125", 1_000_000),
        "cached_input_tokens": ("0", 1_000_000), "cache_creation_input_tokens": ("37.5", 1_000_000),
    }


def test_missing_reference_package_is_explained_without_preventing_parameters(api, monkeypatch):
    client, _, _ = api
    monkeypatch.setattr(importer, "_reference", lambda _: (_ for _ in ()).throw(HTTPException(503)))
    entry = preview(client)
    assert not entry["pricing"]["available"] and entry["reference"] is None
    assert entry["pricing"]["issues"] == {"reference": "reference_unavailable"}
    denied = apply(client, entry)
    assert denied.status_code == 409 and denied.json()["detail"]["code"] == "reference_unavailable"
    assert client.get(MODELS).json()["total"] == 0
    assert apply(client, entry, prices=False).json()["model"]["prices"] == {}


def test_legacy_compatibility_without_exact_threshold_is_not_applied(api):
    client, _, body = api
    body["openai"]["models"]["fixture-model"]["cost"]["context_over_200k"] = {"input": "2.5", "output": "12"}
    entry = preview(client)
    assert entry["pricing"]["issues"] == {"chat": "unknown_context_threshold"}
    assert not entry["pricing"]["available"] and entry["pricing"]["after"] == {}
    assert apply(client, entry).status_code == 409
    assert apply(client, entry, prices=False).json()["model"]["prices"] == {}


def test_real_directory_tier_shape_saves_updates_and_protects_manual_schedule(api):
    client, _, body = api
    tiers = {"input": 16, "output": 60, "cache_read": "0.8", "cache_write": 20}
    cost = {"input": 8, "output": 40, "cache_read": "0.4", "cache_write": 10, "input_audio": 8,
            "tiers": [{"tier": {"type": "context", "size": 272000}, **tiers}], "context_over_200k": dict(tiers)}
    body["openai"]["models"]["fixture-model"]["cost"] = cost
    entry = preview(client)
    assert entry["pricing"]["source_context_tiers"] == [{"above_tokens": 272000, "prices": tiers}]
    assert entry["item"]["prices"] == cost and entry["pricing"]["available"]
    response = apply(client, entry)
    assert response.status_code == 200, response.text
    created = response.json()["model"]
    identifier = created["id"]
    url = f"{MODELS}/{identifier}"
    saved = client.get(url).json()
    assert {key: (value["credits_per_unit"], value["context_tiers"][0]["credits_per_unit"])
            for key, value in saved["prices"]["chat"].items()} == {
        "input_tokens": ("800", "1600"), "output_tokens": ("4000", "6000"),
        "cached_input_tokens": ("40", "80"), "cache_creation_input_tokens": ("1000", "2000"),
    }
    # 旧写接口只编辑基础单价，必须保留同一单位的上下文档位及独立缓存创建价。
    policies = [{"capability": f"llm_{key}", **{field: value[field] for field in ("unit", "unit_size", "credits_per_unit")}}
                for key, value in saved["prices"]["chat"].items() if key != "cache_creation_input_tokens"]
    legacy = client.put(f"/site/admin/model-pricing/models/{identifier}", json={"version": saved["version"], "policies": policies})
    assert legacy.status_code == 200 and legacy.json()["configured"], legacy.text
    assert client.get(url).json()["prices"] == saved["prices"]
    changed = saved["prices"]["chat"]["input_tokens"]["context_tiers"][0]
    changed["credits_per_unit"] = "1650"
    payload = {"version": legacy.json()["version"], "prices": saved["prices"], "sales_multiplier": "2"}
    updated = client.post(f"{url}/price-apply", json=payload)
    assert updated.status_code == 200, updated.text
    cost["context_over_200k"].update({"input": 17, "output": 65})
    cost["tiers"][0].update({"input": 17, "output": 65})
    next_preview = preview(client, catalog_model_id=identifier)
    assert next_preview["pricing"]["manual_fields"] == ["input_tokens"]
    same = apply(client, next_preview, parameters=False, catalog_model_id=identifier).json()["model"]
    assert same["id"] == identifier and same["sales_multiplier"] == "2"
    assert same["prices"]["chat"]["input_tokens"]["context_tiers"][0]["credits_per_unit"] == "1650"
    assert same["prices"]["chat"]["output_tokens"]["context_tiers"][0]["credits_per_unit"] == "6500"
    next_preview = preview(client, catalog_model_id=identifier)
    overridden = apply(client, next_preview, parameters=False, allow_manual_prices=True,
                       catalog_model_id=identifier).json()["model"]
    assert overridden["prices"]["chat"]["input_tokens"]["context_tiers"][0]["credits_per_unit"] == "1700"


def test_legacy_or_partial_editor_cannot_drop_tiers_without_explicit_clear(api):
    client, _, body = api
    body["openai"]["models"]["fixture-model"]["cost"]["tiers"] = [
        {"tier": {"size": 4096}, "input": "0.45", "output": "3", "cache_read": "0.1"}]
    row = apply(client, preview(client)).json()["model"]
    url = f"{MODELS}/{row['id']}"
    chat = row["prices"]["chat"]
    chat.pop("cached_input_tokens")
    chat["input_tokens"].pop("context_tiers")
    chat["input_tokens"]["unit_size"] = 1000
    payload = {"version": row["version"], "prices": {"chat": chat}, "sales_multiplier": "1"}
    assert client.post(f"{url}/price-preview", json=payload).status_code == 422
    chat["input_tokens"]["unit_size"] = 1_000_000
    saved = client.post(f"{url}/price-apply", json=payload)
    assert saved.status_code == 200, saved.text
    prices = saved.json()["prices"]
    assert prices["chat"]["input_tokens"]["context_tiers"][0]["credits_per_unit"] == "45"
    assert prices["chat"]["cached_input_tokens"]["context_tiers"][0]["credits_per_unit"] == "10"
    prices["chat"]["input_tokens"]["context_tiers"] = []
    payload.update(version=saved.json()["version"], prices=prices)
    cleared = client.post(f"{url}/price-apply", json=payload).json()["prices"]["chat"]
    assert "context_tiers" not in cleared["input_tokens"]
    assert cleared["cached_input_tokens"]["context_tiers"][0]["above_tokens"] == 4096


def test_manual_price_drafts_do_not_modify_or_erase_price_for_disabled_capability(api):
    client, _, _ = api
    created = apply(client, preview(client), parameters=False).json()["model"]
    assert created["capabilities"] == [] and "chat" in created["prices"]
    url = f"{MODELS}/{created['id']}"
    params = {"version": created["version"], "sales_multiplier": "1", "prices": created["prices"]}
    unchanged = client.post(f"{url}/price-preview", json=params)
    assert unchanged.status_code == 200, unchanged.text
    params["prices"]["chat"]["input_tokens"]["credits_per_unit"] = "9"
    assert client.post(f"{url}/price-preview", json=params).status_code == 422
    params["prices"] = {}
    assert client.post(f"{url}/price-preview", json=params).json()["preview_token"] == unchanged.json()["preview_token"]
    saved = client.post(f"{url}/price-apply", json=params)
    assert saved.status_code == 200, saved.text
    assert saved.json()["prices"]["chat"]["input_tokens"]["credits_per_unit"] == "30"
    assert saved.json()["capabilities"] == []


def test_reference_change_only_invalidates_selected_price_and_source_change_invalidates_all(api, monkeypatch):
    client, _, body = api
    old = preview(client)
    monkeypatch.setattr(importer, "_reference", lambda _: (None, Decimal(150), {"id": "new"}, "changed"))
    assert apply(client, old).json()["detail"]["code"] == "stale_preview"
    assert apply(client, old, prices=False).status_code == 200
    old = preview(client)
    body["openai"]["models"]["fixture-model"]["limit"]["output"] = 2410
    assert apply(client, old, prices=False).json()["detail"]["code"] == "stale_preview"


def test_fixed_keys_and_retirement_release_active_uniques(api):
    client, engine, _ = api
    saved = apply(client, preview(client)).json()["model"]
    payload = {"name": "Manual", "model_key": saved["model_key"]}
    assert client.post(MODELS, json=payload).json()["detail"]["code"] == "duplicate_model_key"
    assert client.put(f"{MODELS}/{saved['id']}", json={"version": saved["version"], "model_key": "other"}).json()["detail"]["code"] == "immutable_model_key"
    with Session(engine) as db:
        retired = db.get(CatalogModel, UUID(saved["id"]))
        retired.retired_at = datetime.now(timezone.utc)
        alias = db.scalar(select(CatalogModelSource).where(CatalogModelSource.model_id == retired.id))
        alias.retired_at = retired.retired_at
        db.commit()
    assert client.get(f"{MODELS}/{saved['id']}").status_code == 404
    assert client.get(MODELS).json()["total"] == 0
    fresh = apply(client, preview(client)).json()["model"]
    assert fresh["model_key"] == saved["model_key"] and fresh["id"] != saved["id"]


def test_same_preview_concurrent_writes_have_one_model_and_source(api):
    client, engine, _ = api
    same_preview = preview(client)
    barrier = Barrier(2)

    def run():
        barrier.wait(timeout=5)
        return apply(client, same_preview).status_code

    with ThreadPoolExecutor(2) as executor:
        workers = [executor.submit(run), executor.submit(run)]
        assert sorted(worker.result(timeout=10) for worker in workers) == [200, 409]
    with Session(engine) as db:
        assert db.scalar(select(func.count()).select_from(CatalogModel)) == 1
        assert db.scalar(select(func.count()).select_from(CatalogModelSource)) == 1


def test_legacy_catalog_source_used_before_creating_same_canonical(api):
    client, engine, _ = api
    with Session(engine) as db:
        row = CatalogModel(name="legacy", model_key="legacy-import", source_key=ALIAS)
        db.add(row)
        db.flush()
        db.add(CatalogModelSource(id=uuid4(), model_id=row.id, source="models.dev", source_key=ALIAS))
        identity = str(row.id)
        db.commit()
    result = preview(client)
    assert result["resolution"] == "existing" and result["model"]["id"] == identity
    saved = apply(client, result, parameters=False, prices=False)
    assert saved.json()["model"]["id"] == identity and saved.json()["model"]["canonical_model_id"] == "openai/fixture-model"
