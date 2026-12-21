"""验证归档不破坏既有图片与思考凭证，也不会重新调用上游。"""
import hashlib
import io
import json
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timezone
from decimal import Decimal
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, select
from sqlalchemy.pool import StaticPool

from app import main
from app.billing.credits import authorization_hold
from app.identity import auth
from app.images import adapters, routes, tasks
from app.images.schemas import ImageInput
from app.infra.db import Base, sessionmaker
from app.models import (
    BillingSnapshot, CreditLedgerEntry, ImageTask, ModelConnection, SiteModelProvider,
    ThinkingTest, UsageEvent, UserCreditAccount,
)
from test_auth import legacy_skill_accounts, register
from test_image_tasks import configure, png
from test_resources import access_for
from test_thinking_diagnostics import configured as configure_thinking


@pytest.fixture
def accounts(monkeypatch, legacy_skill_accounts):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)

    @event.listens_for(engine, "connect")
    def enable_foreign_keys(connection, _):
        connection.execute("PRAGMA foreign_keys = ON")

    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine)
    with factory() as db:
        monkeypatch.setitem(main.app.dependency_overrides, main.get_db, lambda: db)
        monkeypatch.setattr(auth, "rate_limit", lambda *_args, **_kwargs: None)
        clients = [TestClient(main.app, headers={"X-RAG-Request": "1"}) for _ in range(3)]
        try:
            yield clients, db
        finally:
            for client in clients:
                client.close()
    engine.dispose()


@pytest.fixture
def resource_store(monkeypatch):
    from app.files import downloads, workspace
    from app.infra import storage

    objects = {}

    def upload(stream, key, _mime):
        objects[key] = stream.read()

    monkeypatch.setattr(workspace, "upload_fileobj", upload)
    monkeypatch.setattr(storage, "delete_object", lambda key: objects.pop(key, None))
    monkeypatch.setattr(downloads, "download_range_fileobj", lambda key, first, last: io.BytesIO(objects[key][first:last + 1]))
    monkeypatch.setattr("app.files.shared.backend", lambda _db: None)


def archive(client, mapping):
    identifier, connection = mapping["id"], mapping["connection_id"]
    url = f"/site/admin/model-mappings/{identifier}"
    updated = client.put(url, json={key: mapping[key] for key in (
        "name", "model", "connection_id", "connection_version", "version")}
        | {"enabled": False})
    assert updated.status_code == 200, updated.text
    removed = client.request("DELETE", url, json={"version": updated.json()["version"]})
    assert removed.status_code == 204, removed.text
    removed = client.request("DELETE", f"/site/admin/model-connections/{connection}",
                             json={"version": mapping["connection_version"]})
    assert removed.status_code == 204, removed.text


def billing_records(db, account_id, request_id):
    db.expire_all()
    balance = db.get(UserCreditAccount, account_id).balance
    ledger = [(row.id, row.amount) for row in db.scalars(select(CreditLedgerEntry).where(
        CreditLedgerEntry.account_id == account_id).order_by(CreditLedgerEntry.id))]
    snapshots = [(row.id, deepcopy(row.context)) for row in db.scalars(select(BillingSnapshot).where(
        BillingSnapshot.request_id == request_id).order_by(BillingSnapshot.id))]
    usage = [(row.id, row.credits, deepcopy(row.policy_snapshot)) for row in db.scalars(select(UsageEvent).where(
        UsageEvent.request_id == request_id).order_by(UsageEvent.id))]
    return balance, ledger, snapshots, usage


@pytest.mark.parametrize("legacy_save_failed", [False, True])
def test_archived_images_preserve_receipt_download_and_storage_retry(accounts, monkeypatch, resource_store, legacy_save_failed):
    client, db, identity = configure(accounts, monkeypatch)
    uid = UUID(identity["user"]["id"])
    actor = access_for(client, db)
    mapping = client.get("/site/admin/model-mappings").json()[0]
    mapping_id = UUID(mapping["id"])
    connection_id = UUID(mapping["connection_id"])
    key, identifier = str(uuid4()), uuid4()
    payload = ImageInput(prompt="测试图片")
    request = {"prompt": payload.prompt, "idempotency_key": key}
    raw = png()
    attempts = []

    def generate(_snapshot, secret, *_):
        assert secret
        attempts.append(1)
        return [(raw, "image/png")], "fixture-upstream", {}

    monkeypatch.setattr(adapters, "generate", generate)
    monkeypatch.setattr(routes, "dispatch", lambda _: None)
    factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False)
    if legacy_save_failed:
        from app.files import workspace

        # 重建旧版排队快照：仍携带供应商密钥，但交付重试只读加密图片。
        connection = db.get(ModelConnection, connection_id)
        old_payload = payload.model_dump(mode="json", exclude={"model_id"})
        digest = hashlib.sha256(json.dumps(old_payload, sort_keys=True).encode()).hexdigest()
        authorization_hold(db, uid, uid, identifier, Decimal("3.25"))
        db.add(ImageTask(id=identifier, account_id=uid, actor_user_id=uid, model_id=mapping_id,
            session_hash=actor.session_hash, idempotency_key=key, content_hash=digest, status="queued",
            payload={**old_payload, "size": "1024x1024", "quality": "standard"},
            snapshot={"connection_id": str(connection_id), "protocol": "openai_images", "base_url": connection.base_url,
                "timeout": 60, "rate": "3.25", "model_version": 1, "model": mapping["model"]},
            encrypted_credentials=connection.encrypted_api_key, held_credits=Decimal("3.25")))
        db.commit()

        def fail_upload(*_):
            raise OSError("合成存储写入失败")

        with monkeypatch.context() as unavailable:
            unavailable.setattr(workspace, "upload_fileobj", fail_upload)
            tasks.run(identifier, factory)
    else:
        accepted = client.post("/image-tasks", json=request)
        assert accepted.status_code == 202, accepted.text
        identifier = UUID(accepted.json()["task_id"])
        tasks.run(identifier, factory)

    row = db.get(ImageTask, identifier)
    # 固定终态回执时间，避免归档与任务完成落在同一秒而掩盖时间被重写。
    row.updated_at = datetime(2020, 1, 2, 3, 4, 5, tzinfo=timezone.utc)
    db.commit()
    db.refresh(row)
    updated_at = row.updated_at
    before = billing_records(db, uid, identifier)
    receipt = client.get(f"/image-tasks/{identifier}").json()
    snapshot, outputs = deepcopy(row.snapshot), deepcopy(row.outputs)
    assert len(attempts) == 1 and row.charged_credits == Decimal("3.25")
    assert row.status == ("save_failed" if legacy_save_failed else "completed"), row.error
    assert bool(row.encrypted_credentials) is legacy_save_failed
    assert len(before[-1]) == 1

    archive(client, mapping)
    db.expire_all()
    assert db.get(SiteModelProvider, mapping_id) is None
    assert db.get(ModelConnection, connection_id) is None
    saved_mapping = db.get(SiteModelProvider, mapping_id, execution_options={"include_deleted": True})
    saved_connection = db.get(ModelConnection, connection_id, execution_options={"include_deleted": True})
    assert saved_mapping.deleted_at and saved_mapping.connection_id == connection_id
    assert saved_connection.deleted_at and not saved_connection.encrypted_api_key
    row = db.get(ImageTask, identifier)
    assert row.model_id == mapping_id and row.upstream_request_id == "fixture-upstream"
    assert row.snapshot == snapshot and row.outputs == outputs and not row.encrypted_credentials
    assert row.updated_at == updated_at
    assert client.get(f"/image-tasks/{identifier}").json() == receipt
    assert client.get(f"/image-tasks/by-request/{key}").json() == receipt
    assert client.post("/image-tasks", json=request).json() == receipt
    assert client.post("/image-tasks", json={**request, "prompt": "改用同一请求编号"}).status_code == 409
    assert client.post("/image-tasks", json={**request, "idempotency_key": str(uuid4())}).status_code == 503

    if legacy_save_failed:
        retry = client.post(f"/image-tasks/{identifier}/retry-save")
        assert retry.status_code == 200 and retry.json()["status"] == "saving"
    tasks.run(identifier, factory)
    tasks.run(identifier, factory)
    completed = client.get(f"/image-tasks/{identifier}").json()
    assert completed["status"] == "completed" and len(completed["files"]) == 1
    assert client.get(completed["files"][0]["download_url"]).content == raw
    assert client.post(f"/image-tasks/{identifier}/retry-save").status_code == 409
    assert len(attempts) == 1 and billing_records(db, uid, identifier) == before


def test_edit_resolves_live_route_after_reference_refresh_commits(accounts, monkeypatch):
    from types import SimpleNamespace

    from app.files import workspace

    client, db, identity = configure(accounts, monkeypatch)
    uid = UUID(identity["user"]["id"])
    mapping = client.get("/site/admin/model-mappings").json()[0]
    before = billing_records(db, uid, uuid4())

    def refresh(db, _access, _reference):
        # 对象元数据变化时会提交事务；此时还没有可保护该线路的图片任务。
        db.commit()
        archive(client, mapping)
        return None, SimpleNamespace(content_type="image/png")

    monkeypatch.setattr(workspace, "resolve_input", refresh)
    response = client.post("/image-tasks", json={"operation": "edit", "prompt": "编辑合成图片",
        "references": [{"id": str(uuid4()), "version": 1}], "idempotency_key": str(uuid4())})
    assert response.status_code == 503, response.text
    assert db.scalar(select(ImageTask.id)) is None
    assert billing_records(db, uid, uuid4()) == before


def test_archived_thinking_probe_returns_only_original_receipt(accounts, monkeypatch):
    client, db, identity, mapping = configure_thinking(accounts, monkeypatch, published=False)
    uid = UUID(identity["user"]["id"])
    identifier = UUID(mapping["id"])
    request_id = uuid4()
    payload = {"request_id": str(request_id), "version": mapping["version"],
               "connection_version": mapping["connection_version"], "thinking_config_version": 1, "option_id": "strong"}
    url = f"/site/admin/llm-providers/{identifier}/thinking/test"
    attempts = []

    @contextmanager
    def stream(*_args, **_kwargs):
        attempts.append(1)
        yield httpx.Response(200, headers={"content-type": "text/event-stream"}, content=(
            'data: {"choices":[{"delta":{"reasoning_content":"private-fixture"}}]}\n\n'
            'data: {"choices":[{"delta":{"content":"391"},"finish_reason":"stop"}]}\n\n'
            'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n'
            'data: [DONE]\n\n'))

    monkeypatch.setattr(httpx, "stream", stream)
    response = client.post(url, json=payload)
    assert response.status_code == 200 and response.json()["completed"], response.text
    assert "private-fixture" not in response.text and "secret" not in response.text
    receipt = response.json()
    before = billing_records(db, uid, request_id)
    archive(client, mapping)
    assert client.get(f"/site/admin/model-mappings/{identifier}").status_code == 404
    assert client.post(url, json=payload).json() == receipt
    assert client.post(url, json={**payload, "option_id": None}).status_code == 409
    assert client.post(url, json={**payload, "connection_version": mapping["connection_version"] + 1}).status_code == 409
    assert client.post(url, json={**payload, "request_id": str(uuid4())}).status_code == 404
    (_, outsider, _), _ = accounts
    register(outsider, "outside-fixture@example.com")
    assert outsider.post(url, json=payload).status_code == 403
    assert attempts == [1] and billing_records(db, uid, request_id) == before
    saved = db.get(ThinkingTest, request_id)
    assert saved.provider_id == identifier and saved.result == receipt
