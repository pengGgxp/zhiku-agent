from datetime import datetime, timezone
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from app.model_catalog import shared_providers
from app.models import (
    ImageModelSettings, ImageTask, LLMProviderConfig, ModelBillingSettings, SiteAuditEvent, SiteModelProvider, User,
    UserModelPolicy,
)
from test_shared_providers import provider
from test_supplier_mapping_delete import _bound_mapping, site


def _preview(client, path, version):
    response = client.post(f"{path}/removal-preview", json={"version": version})
    assert response.status_code == 200, response.text
    return response.json()


def _remove(client, path, version, token=None):
    return client.request("DELETE", path, json={"version": version, "preview_token": token})


@pytest.mark.parametrize("prefix", ["model-mappings", "llm-providers"])
def test_preview_confirms_all_impacts_atomically(site, prefix):
    client, db, _ = site
    _, row, account, config = _bound_mapping(site)
    mapping_id, version = row.id, row.version
    path = f"/site/admin/{prefix}/{mapping_id}"
    settings = db.get(ModelBillingSettings, 1)
    settings.default_provider_id = mapping_id
    site_version = settings.version
    image = ImageModelSettings(id=1, version=2, generate_model_id=row.model_id, edit_model_id=row.model_id,
                               generate_legacy_mapping_id=mapping_id)
    binding = db.get(LLMProviderConfig, UUID(config.provider_id))
    binding.active = True
    policy = UserModelPolicy(user_id=account, available_models=[str(mapping_id)], default_model=str(mapping_id),
                             billing_multiplier_percent=75, version=3)
    row.legacy_prices = {"llm_input_tokens": {"credits_per_unit": "3"}}
    db.add_all([image, policy])
    db.commit()

    preview = _preview(client, path, version)
    assert preview["version"] == version and preview["blockers"] == [] and preview["affected_accounts"] == 1
    assert {item["code"]: item["count"] for item in preview["impacts"]} == dict.fromkeys((
        "site_default", "image_generate_default", "workspace_binding", "account_allowlist", "account_default",
        "legacy_prices"), 1)
    assert _remove(client, path, version).status_code == 409
    assert _remove(client, path, version, "0" * 64).status_code == 409
    assert settings.default_provider_id == mapping_id and binding.active and policy.default_model == str(mapping_id)
    assert _remove(client, path, version, preview["preview_token"]).status_code == 204
    db.expire_all()
    assert settings.default_provider_id is None and settings.version == site_version + 1
    assert image.generate_model_id is None and image.generate_legacy_mapping_id is None
    assert image.edit_model_id == row.model_id and image.version == 3
    assert policy.available_models == [] and policy.default_model is None and policy.version == 4
    assert policy.billing_multiplier_percent == 75
    assert binding.site_provider_id == mapping_id and not binding.active and not binding.enabled
    assert row.deleted_at is not None and row.legacy_prices == {"llm_input_tokens": {"credits_per_unit": "3"}}
    audit = db.scalar(select(SiteAuditEvent).where(SiteAuditEvent.action == "models.deleted"))
    assert audit.details == {"count": 1, "fields": {item["code"]: item["count"] for item in preview["impacts"]}}
    assert _remove(client, path, version, preview["preview_token"]).status_code == 404


@pytest.mark.parametrize("change", ["identity", "version", "new_effect", "actor", "different_mapping"])
def test_preview_is_bound_to_configuration_and_actor(site, monkeypatch, change):
    client, db, identity = site
    mapping = provider(client)
    mapping_id, version = UUID(mapping["id"]), mapping["version"]
    path = f"/site/admin/model-mappings/{mapping_id}"
    user = db.get(User, UUID(identity["user"]["id"]))
    other = User(email=f"other-{uuid4()}@example.com", name="管理员")
    db.add(other)
    db.flush()
    policy = UserModelPolicy(user_id=user.id, available_models=[str(mapping_id)])
    db.add(policy)
    db.commit()
    original = _preview(client, path, version)
    if change == "identity":
        policy.available_models = []
        db.add(UserModelPolicy(user_id=other.id, available_models=[str(mapping_id)]))
    elif change == "version":
        policy.version += 1
    elif change == "new_effect":
        db.get(ModelBillingSettings, 1).default_provider_id = mapping_id
    elif change == "actor":
        from app import main
        from app.identity.site_auth import site_admin
        monkeypatch.setitem(main.app.dependency_overrides, site_admin, lambda: other)
    else:
        second = provider(client, "other")
        path = f"/site/admin/model-mappings/{second['id']}"
        version = second["version"]
    db.commit()
    actual = _preview(client, path, version)
    if change in ("identity", "version", "actor"):
        assert original["impacts"] == actual["impacts"] and original["affected_accounts"] == actual["affected_accounts"]
    assert original["preview_token"] != actual["preview_token"]
    assert _remove(client, path, version, original["preview_token"]).status_code == 409
    assert _remove(client, path, version, actual["preview_token"]).status_code == 204


def test_real_blocker_prevents_confirmation_and_requires_new_preview(site):
    client, db, _ = site
    _, row, account, _ = _bound_mapping(site)
    mapping_id, version = row.id, row.version
    path = f"/site/admin/model-mappings/{mapping_id}"
    settings = db.get(ModelBillingSettings, 1)
    settings.default_provider_id = mapping_id
    db.commit()
    valid = _preview(client, path, version)["preview_token"]
    image = ImageTask(account_id=account, actor_user_id=account, model_id=mapping_id, session_hash="session",
                      idempotency_key="test", content_hash="digest", payload={}, snapshot={},
                      encrypted_credentials="old", held_credits=0)
    db.add(image)
    db.commit()
    blocked = _preview(client, path, version)
    assert blocked["blockers"] and blocked["preview_token"] is None
    assert _remove(client, path, version, valid).status_code == 409
    assert settings.default_provider_id == mapping_id
    image.status = "saving"
    image.settled = True
    image.outputs = [{"encrypted_data": "persisted", "mime": "image/png", "size": 12}]
    image.updated_at = datetime(2020, 1, 2, 3, 4, 5, tzinfo=timezone.utc)
    db.commit()
    db.refresh(image)
    updated_at = image.updated_at
    assert _remove(client, path, version, blocked["preview_token"]).status_code == 409
    valid = _preview(client, path, version)["preview_token"]
    assert _remove(client, path, version, valid).status_code == 204
    db.refresh(image)
    assert image.encrypted_credentials == "" and image.updated_at == updated_at
    assert image.status == "saving" and image.outputs == [{"encrypted_data": "persisted", "mime": "image/png", "size": 12}]


def test_mapping_version_conflicts_and_historical_binding_not_counted(site):
    client, db, _ = site
    _, row, _, config = _bound_mapping(site)
    path = f"/site/admin/model-mappings/{row.id}"
    version = row.version
    original = _preview(client, path, version)
    assert original["affected_accounts"] == 0 and original["impacts"] == []
    row.version += 1
    db.commit()
    assert client.post(f"{path}/removal-preview", json={"version": version}).status_code == 409
    assert _remove(client, path, version, original["preview_token"]).status_code == 409
    assert _remove(client, path, version + 1, original["preview_token"]).status_code == 409
    assert _remove(client, path, version + 1).status_code == 204
    saved = db.get(LLMProviderConfig, UUID(config.provider_id))
    assert not saved.active and saved.enabled and saved.site_provider_id == row.id


def test_confirmed_removal_rolls_back_configuration_on_failure(site, monkeypatch):
    client, db, _ = site
    _, row, account, config = _bound_mapping(site)
    path = f"/site/admin/model-mappings/{row.id}"
    version = row.version
    identifier = row.id
    settings = db.get(ModelBillingSettings, 1)
    settings.default_provider_id = identifier
    binding = db.get(LLMProviderConfig, UUID(config.provider_id))
    binding.active = True
    policy = UserModelPolicy(user_id=account, available_models=[str(identifier)])
    db.add(policy)
    db.commit()
    token = _preview(client, path, version)["preview_token"]
    original = shared_providers.record

    def fail(db, actor, action, *args, **kwargs):
        if action == "models.deleted":
            db.flush()
            raise RuntimeError("模拟归档后的保存失败")
        return original(db, actor, action, *args, **kwargs)

    monkeypatch.setattr(shared_providers, "record", fail)
    with pytest.raises(RuntimeError, match="模拟归档后的保存失败"):
        _remove(client, path, version, token)
    db.expire_all()
    assert db.get(SiteModelProvider, identifier).deleted_at is None
    assert settings.default_provider_id == identifier and binding.enabled and binding.active
    assert policy.available_models == [str(identifier)]
    assert db.scalar(select(SiteAuditEvent.id).where(SiteAuditEvent.action == "models.deleted")) is None
