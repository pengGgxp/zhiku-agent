from uuid import UUID

import pytest
from sqlalchemy import select

from app.infra.config import Settings
from app.model_catalog import shared_providers as shared
from app.models import CatalogModel, LLMProviderConfig, SiteModelProvider
from test_auth import accounts as user_accounts
from test_auth import register
from test_shared_providers import setup_site
from test_supplier_sync import _connection, accounts


def _price(value, unit="tokens", size=1000, **overrides):
    return {"unit": unit, "unit_size": size, "credits_per_unit": value, "enabled": True, **overrides}


@pytest.mark.parametrize("prefix", ["model-mappings", "llm-providers"])
def test_legacy_sale_requires_confirmation_before_relink_or_delete(accounts, monkeypatch, prefix):
    client, db, _ = setup_site(accounts, monkeypatch)
    connection = _connection(client)
    chat = {name: _price("2") for name in ("input_tokens", "cached_input_tokens", "output_tokens")}
    old = CatalogModel(name="Original", capabilities=["chat", "image_generation"], prices={"chat": chat})
    target = CatalogModel(name="Destination", capabilities=["chat", "image_generation"], prices={})
    legacy = {"llm_input_tokens": _price("4")}
    mapping = SiteModelProvider(name="Supplier model", model="alias", key="legacy-price-fixture",
        connection_id=UUID(connection["id"]), catalog_model=old, enabled=True, supports_chat=True,
        capabilities=["chat"], legacy_prices=legacy)
    db.add_all([mapping, target])
    db.commit()
    mapping_id, original_id, target_id = mapping.id, old.id, target.id
    path = f"/site/admin/{prefix}/{mapping_id}"
    price_path = f"/site/admin/unified-models/{original_id}"
    payload = {"name": mapping.name, "model": mapping.model, "connection_id": connection["id"],
        "connection_version": connection["version"], "version": mapping.version, "enabled": False}

    def relink():
        return client.put(path, json={**payload, "model_id": str(target_id)})

    def delete():
        return client.request("DELETE", path, json={"version": payload["version"]})

    result = relink()
    assert result.status_code == 409 and "不可更换" in result.json()["detail"]
    result = delete()
    assert result.status_code == 409 and "预览并确认移除影响" in result.json()["detail"]
    removal = client.post(f"{path}/removal-preview", json={"version": payload["version"]})
    assert removal.status_code == 200 and removal.json()["impacts"] == [{"code": "legacy_prices", "count": 1}]
    assert mapping.model_id == original_id and mapping.enabled and mapping.legacy_prices == legacy

    disabled = client.put(path, json={**payload, "model_id": str(original_id)})
    assert disabled.status_code == 200, disabled.text
    assert not disabled.json()["enabled"] and disabled.json()["effective_capabilities"] == ["chat"]
    payload["version"] = disabled.json()["version"]
    assert mapping.legacy_prices == legacy
    assert delete().status_code == 409

    draft = {"version": old.version, "prices": {"chat": chat}, "sales_multiplier": "1"}
    response = client.post(f"{price_path}/price-preview", json=draft)
    assert response.status_code == 200, response.text
    preview = response.json()
    assert preview["requires_confirmation"] and preview["legacy_conflicts"][0]["mapping_id"] == str(mapping_id)
    assert client.post(f"{price_path}/price-apply", json={**draft, "preview_token": preview["preview_token"]}).status_code == 409
    assert relink().status_code == 409
    confirmed = client.post(f"{price_path}/price-apply", json={**draft,
        "preview_token": preview["preview_token"], "confirm_price_conflicts": True})
    assert confirmed.status_code == 200, confirmed.text
    assert mapping.legacy_prices == {}
    changed = relink()
    assert changed.status_code == 409, changed.text
    assert client.get(path).json()["model_id"] == str(original_id)
    stale = client.request("DELETE", path, json={"version": payload["version"],
                           "preview_token": removal.json()["preview_token"]})
    assert stale.status_code == 409
    assert delete().status_code == 204
    assert client.get(path).status_code == 404
    archived = db.get(SiteModelProvider, mapping_id, execution_options={"include_deleted": True})
    assert archived.deleted_at is not None and archived.model_id == original_id and archived.legacy_prices == {}


def test_mapping_availability_uses_per_key_legacy_and_catalog_prices(user_accounts, monkeypatch):
    client, db, _ = setup_site(user_accounts, monkeypatch)
    (_, ordinary, _), _ = user_accounts
    register(ordinary, "legacy-prices-user@example.com")
    connection = _connection(client)
    image = _price(None, "spec", 1, specs=[{"key": "1:1:native", "unit_size": 1, "credits_per_unit": "0"}])
    catalog = CatalogModel(name="Mixed", capabilities=["chat", "image_generation"], prices={
        "chat": {"cached_input_tokens": _price("0"), "output_tokens": _price("2")},
        "image_generation": image,
    })
    mapping = SiteModelProvider(name="Supplier mixed", key="mixed-price-fixture", model="alias",
        connection_id=UUID(connection["id"]), catalog_model=catalog, enabled=True,
        capabilities=["chat"], supports_chat=True, legacy_prices={"llm_input_tokens": _price("3")})
    db.add(mapping)
    db.commit()
    url = f"/site/admin/model-mappings/{mapping.id}"
    assert client.get(url).json()["available"]
    assert shared.unavailable_reason(db, mapping, None, True) is None
    mapping.legacy_prices = {"llm_input_tokens": _price("3", enabled=False)}
    db.commit()
    assert client.get(url).json()["unavailable_reason"] == "pricing_unconfigured"

    mapping.capabilities = ["image_generation"]
    mapping.supports_chat = False
    mapping.supports_images = True
    mapping.image_config = {"generate": True}
    mapping.legacy_prices = {"image_generation": {**image, "enabled": False}}
    db.commit()
    assert client.get(url).json()["unavailable_reason"] == "pricing_unconfigured"
    mapping.legacy_prices = {}
    db.commit()
    assert client.get(url).json()["available"]
    catalog.prices = {}
    mapping.legacy_prices = {"image_generation": image}
    db.commit()
    assert client.get(url).json()["available"]
    public = ordinary.get("/models")
    assert public.status_code == 200, public.text
    model, = public.json()["models"]
    assert model["id"] == str(catalog.id) and model["capabilities"] == ["image_generation"]
    assert not {"supports_images", "input_modalities", "input_modality_options"} & model.keys()
    choices = ordinary.get("/models/available")
    assert choices.status_code == 200 and choices.json()["providers"] == []

    disabled = client.put(url, json={"name": mapping.name, "model": mapping.model,
        "connection_id": connection["id"], "connection_version": connection["version"],
        "version": mapping.version, "enabled": False})
    assert disabled.status_code == 200, disabled.text
    assert disabled.json()["effective_capabilities"] == ["image_generation"]
    assert disabled.json()["image_config"]["generate"] and disabled.json()["supports_images"]
    assert disabled.json()["legacy_supports_images"] is True
    assert disabled.json()["supports_chat"] is False
    assert "input_modalities" not in disabled.json()["effective_technical_parameters"]
    assert mapping.legacy_prices == {"image_generation": image}


def test_legacy_creation_paths_initialise_chat_capability(accounts, monkeypatch):
    client, db, session = setup_site(accounts, monkeypatch)
    connection = _connection(client)
    body = {"name": "Legacy API Model", "model": "legacy-chat",
        "connection_id": connection["id"], "connection_version": connection["version"]}
    assert client.post("/site/admin/llm-providers", json=body).status_code == 422
    catalog = CatalogModel(name="Explicit standard", capabilities=["chat"], prices={})
    db.add(catalog)
    db.commit()
    created = client.post("/site/admin/llm-providers", json={**body, "model_id": str(catalog.id)})
    assert created.status_code == 201, created.text
    assert db.get(CatalogModel, UUID(created.json()["model_id"])).capabilities == ["chat"]
    workspace = UUID(session["user"]["id"])
    db.add(LLMProviderConfig(account_id=workspace, key="legacy", name="Legacy workspace model", model="old-chat",
        base_url="https://old.example/v1", encrypted_api_key="enc:key", enabled=True, active=True))
    db.commit()
    with pytest.raises(ValueError, match="停止自动迁移"):
        shared.migrate_connections(db, Settings())
    binding = db.scalar(select(LLMProviderConfig).where(LLMProviderConfig.key == "legacy"))
    assert binding.site_provider_id is None
