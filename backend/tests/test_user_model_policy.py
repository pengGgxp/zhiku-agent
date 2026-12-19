from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from app.models import CatalogModel, SiteAuditEvent, SiteModelProvider, User, UserModelPolicy
from test_auth import register
from test_shared_providers import provider, setup_site


def setup_policy_accounts(accounts):
    (admin, member, _), db = accounts
    admin_identity = register(admin, "policy-admin@example.com", "Policy admin")
    member_identity = register(member, "policy-user@example.com", "Policy user")
    db.get(User, UUID(admin_identity["user"]["id"])).is_site_admin = True
    db.commit()
    return admin, member, db, admin_identity, member_identity


def test_site_admin_can_update_user_model_policy_and_normal_user_cannot(accounts):
    admin, member, db, _admin_identity, target_identity = setup_policy_accounts(accounts)
    target_id = target_identity["user"]["id"]

    response = admin.put(
        f"/site/admin/users/{target_id}/model-policy",
        json={
            "billing_multiplier_percent": 125,
            "version": 0,
        },
    )
    assert response.status_code == 200, response.text
    policy = db.get(UserModelPolicy, UUID(target_id))
    assert policy.billing_multiplier_percent == 125
    assert policy.version == 1

    denied = member.put(
        f"/site/admin/users/{target_id}/model-policy",
        json={
            "billing_multiplier_percent": 150,
            "version": 1,
        },
    )
    assert denied.status_code == 403


def test_model_policy_rejects_stale_version_and_invalid_default(accounts):
    admin, _member, db, _admin_identity, target_identity = setup_policy_accounts(accounts)
    target_id = target_identity["user"]["id"]
    model_id = uuid4()

    stale = admin.put(
        f"/site/admin/users/{target_id}/model-policy",
        json={
            "default_model": None,
            "billing_multiplier_percent": 125,
            "version": 1,
        },
    )
    assert stale.status_code == 409

    invalid_default = admin.put(
        f"/site/admin/users/{target_id}/model-policy",
        json={
            "default_model": str(model_id),
            "billing_multiplier_percent": 125,
            "version": 0,
        },
    )
    assert invalid_default.status_code == 422
    assert db.scalar(select(UserModelPolicy).where(UserModelPolicy.user_id == UUID(target_id))) is None


def test_model_policy_candidates_enforce_site_state_not_historical_allowlist(accounts, monkeypatch):
    admin, db, _ = setup_site(accounts, monkeypatch)
    (_, member, _), _ = accounts
    target_id = UUID(register(member, "preference-user@example.com")["user"]["id"])
    ready = provider(admin, "ready")
    unpublished = provider(admin, "hidden")
    disabled = provider(admin, "disabled")
    unpriced = provider(admin, "unpriced")
    nonchat = provider(admin, "no-chat")
    db.get(SiteModelProvider, UUID(unpublished["id"])).published = False
    db.get(SiteModelProvider, UUID(disabled["id"])).enabled = False
    db.get(CatalogModel, UUID(unpriced["model_id"])).prices = {}
    db.get(CatalogModel, UUID(nonchat["model_id"])).capabilities = []
    legacy_default = unpublished["id"]
    db.add(UserModelPolicy(user_id=target_id, default_model=legacy_default,
                          available_models=[legacy_default], billing_multiplier_percent=125, version=3))
    db.commit()
    path = f"/site/admin/users/{target_id}/model-policy"
    choices = admin.get(f"{path}/default-models")
    assert choices.status_code == 200 and choices.json() == {"items": [{"id": ready["model_id"], "name": "ready"}]}
    for identifier in (unpublished["model_id"], disabled["model_id"], unpriced["model_id"], nonchat["model_id"], ready["id"]):
        assert admin.put(path, json={"default_model": identifier, "version": 3}).status_code == 422

    response = admin.put(path, json={"billing_multiplier_percent": 150, "version": 3})
    assert response.status_code == 200, response.text
    assert response.json()["model_policy"] == {"default_model": unpublished["model_id"],
                                               "billing_multiplier_percent": 150, "version": 4}
    db.expire_all()
    row = db.get(UserModelPolicy, target_id)
    assert row.default_model == legacy_default and row.available_models == [legacy_default]
    assert admin.put(path, json={"default_model": ready["model_id"], "version": 4}).status_code == 200
    response = admin.put(path, json={"billing_multiplier_percent": 155, "version": 5})
    assert response.json()["model_policy"] == {"default_model": ready["model_id"], "billing_multiplier_percent": 155, "version": 6}
    runtime = member.get("/models/available").json()
    assert runtime["default_model_id"] == ready["model_id"]
    assert [item["id"] for item in runtime["models"]] == [ready["model_id"]]
    cleared = admin.put(path, json={"default_model": None, "version": 6})
    assert cleared.json()["model_policy"] == {"default_model": None, "billing_multiplier_percent": 155, "version": 7}
    details = db.scalars(select(SiteAuditEvent).where(SiteAuditEvent.action == "user.model_policy_changed",
                                                    SiteAuditEvent.target_id == str(target_id))).all()
    assert len(details) == 4
    assert next(event.details for event in details if event.details["version"] == 7) == {
        "version": 7, "fields": ["default_model"], "previous_model_id": ready["model_id"], "model_id": None,
        "previous_percent": 155, "billing_multiplier_percent": 155,
    }


def test_legacy_mapping_default_remains_effective_when_only_multiplier_changes(accounts, monkeypatch):
    admin, db, _ = setup_site(accounts, monkeypatch)
    (_, member, _), _ = accounts
    target_id = UUID(register(member, "legacy-default@example.com")["user"]["id"])
    model = provider(admin, "legacy-default")
    db.add(UserModelPolicy(user_id=target_id, default_model=model["id"], available_models=[], version=2))
    db.commit()
    assert member.get("/models/available").json()["default_model_id"] == model["model_id"]
    saved = admin.put(f"/site/admin/users/{target_id}/model-policy", json={"version": 2, "billing_multiplier_percent": 145})
    assert saved.status_code == 200, saved.text
    assert saved.json()["model_policy"] == {"version": 3, "default_model": model["model_id"], "billing_multiplier_percent": 145}
    assert member.get("/models/available").json()["default_model_id"] == model["model_id"]
    db.expire_all()
    assert db.get(UserModelPolicy, target_id).default_model == model["id"]


@pytest.mark.parametrize("body", [{"available_models": []}, {}, {"billing_multiplier_percent": None},
                                  {"billing_multiplier_percent": True}, {"billing_multiplier_percent": 0}])
def test_model_policy_rejects_old_allowlist_and_malformed_preferences(accounts, body):
    admin, _, db, _, target = setup_policy_accounts(accounts)
    target_id = target["user"]["id"]
    assert admin.put(f"/site/admin/users/{target_id}/model-policy", json={"version": 0, **body}).status_code == 422
    assert db.get(UserModelPolicy, UUID(target_id)) is None
