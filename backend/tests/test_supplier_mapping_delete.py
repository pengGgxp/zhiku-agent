from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
import os
from queue import Queue
from time import monotonic, sleep
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.pool import StaticPool

from app import main
from app.conversations.jobs import enqueue
from app.identity import auth
from app.identity.auth import Access
from app.infra.db import Base, Session
from app.model_catalog import shared_providers
from app.model_catalog.providers import lock_model_admission, request_chat_config
from app.models import (
    BillingSnapshot, ChatMessage, Conversation, Document, DocumentStatus, ImageModelSettings, ImageTask,
    IngestionJob, JobState, KnowledgeBase, LLMProviderConfig, ModelBillingSettings, ModelConnection,
    ModelUsageRequest, SiteAuditEvent, SiteModelProvider, ThinkingTest, UsageEvent, User, UserModelPolicy,
)
from test_shared_providers import provider, setup_site


@pytest.fixture
def site(monkeypatch, legacy_skill_accounts):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)

    @event.listens_for(engine, "connect")
    def enable_foreign_keys(connection, _):
        connection.execute("PRAGMA foreign_keys = ON")

    Base.metadata.create_all(engine)
    with Session(engine) as db:
        client = TestClient(main.app, headers={"X-RAG-Request": "1"})
        monkeypatch.setitem(main.app.dependency_overrides, main.get_db, lambda: db)
        monkeypatch.setattr(auth, "rate_limit", lambda *_args, **_kwargs: None)
        try:
            yield setup_site(((client, None, None), db), monkeypatch)
        finally:
            client.close()
    engine.dispose()


def _delete(client, type_, identifier, version):
    return client.request("DELETE", f"/site/admin/{type_}/{identifier}", json={"version": version})


def _bound_mapping(site):
    client, db, session = site
    mapping = provider(client)
    row = db.get(SiteModelProvider, UUID(mapping["id"]))
    account = UUID(session["user"]["id"])
    config = request_chat_config(db, account, row.model_id)
    db.commit()
    return mapping, row, account, config


def _disable(client, mapping):
    result = client.put(f"/site/admin/model-mappings/{mapping['id']}", json={key: mapping[key] for key in (
        "name", "model", "connection_id", "connection_version", "version")} | {"enabled": False})
    assert result.status_code == 200, result.text
    return result.json()["version"]


@pytest.mark.parametrize("endpoint", ["model-mappings", "llm-providers"])
@pytest.mark.parametrize("disable_first", [True, False])
def test_mapping_and_connection_archive_preserves_history(site, endpoint, disable_first):
    client, db, _ = site
    mapping, row, account, config = _bound_mapping(site)
    identifier, binding = row.id, UUID(config.provider_id)
    snapshot = {"mapping_id": str(identifier), "connection_id": str(row.connection_id), "credits_per_unit": "4"}
    db.add(UsageEvent(account_id=account, provider_id=binding, capability="llm_input_tokens", units=1000,
        credits=4, policy_version=1, policy_snapshot=snapshot, idempotency_key=str(uuid4())))
    conversation = Conversation(account_id=account)
    db.add(conversation)
    db.flush()
    message = ChatMessage(conversation_id=conversation.id, sequence=0, role="assistant", content="历史回答",
                          provider_id=binding, catalog_model_id=row.model_id)
    db.add(message)
    thinking = ThinkingTest(request_id=uuid4(), account_id=account, actor_user_id=account, provider_id=identifier,
                            version=mapping["version"], thinking_version=1, status="completed", result={"completed": True})
    image = ImageTask(account_id=account, actor_user_id=account, model_id=identifier, session_hash="session",
                      idempotency_key="historical", content_hash="digest", status="completed", payload={},
                      snapshot={"historical_price": "4"}, outputs=[{"encrypted_data": "old-output"}],
                      encrypted_credentials="old-credential", held_credits=0, settled=True)
    db.add_all([thinking, image])
    # 标准模型策略不是对某一条上游线路的引用。
    db.add(UserModelPolicy(user_id=account, default_model=str(row.model_id), available_models=[str(row.model_id)]))
    db.commit()
    message_id = message.id

    version = _disable(client, mapping) if disable_first else mapping["version"]
    response = _delete(client, "model-connections", mapping["connection_id"], mapping["connection_version"])
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == "此供应商仍有上游模型映射，请先移除这些映射再删除供应商"
    result = _delete(client, endpoint, identifier, version)
    assert result.status_code == 204, result.text
    assert _delete(client, "model-connections", mapping["connection_id"], mapping["connection_version"]).status_code == 204
    # 同一 Session 即使先读取历史行，普通入口也不能将历史记录重新作为活跃线路。
    options = {"include_deleted": True}
    archived = db.get(SiteModelProvider, identifier, execution_options=options)
    connection_id = UUID(mapping["connection_id"])
    archived_connection = db.get(ModelConnection, connection_id, execution_options=options)
    assert archived.deleted_at and not archived.enabled and archived.connection_id == connection_id
    assert archived.name == mapping["name"] and archived.model == mapping["model"]
    assert archived_connection.deleted_at and not archived_connection.enabled
    assert archived_connection.base_url == archived_connection.website_url == archived_connection.encrypted_api_key == ""
    assert db.get(SiteModelProvider, identifier) is None
    assert db.get(ModelConnection, connection_id) is None
    assert client.get(f"/site/admin/{endpoint}/{identifier}").status_code == 404
    assert client.get(f"/site/admin/model-connections/{connection_id}").status_code == 404
    assert all(item["id"] != str(identifier) for item in client.get(f"/site/admin/{endpoint}").json())
    assert all(item["id"] != str(connection_id) for item in client.get("/site/admin/model-connections").json())
    assert client.put(f"/site/admin/{endpoint}/{identifier}", json={
        "name": mapping["name"], "model": mapping["model"], "connection_id": str(connection_id),
        "connection_version": archived_connection.version, "version": archived.version, "enabled": True,
    }).status_code == 404
    assert client.put(f"/site/admin/model-connections/{connection_id}", json={
        "name": archived_connection.name, "base_url": "https://supplier.example/v1",
        "api_protocol": archived_connection.api_protocol, "version": archived_connection.version,
        "api_key": "replacement",
    }).status_code == 404
    assert _delete(client, endpoint, identifier, archived.version).status_code == 404
    assert _delete(client, "model-connections", connection_id, archived_connection.version).status_code == 404
    saved = db.get(LLMProviderConfig, binding)
    assert saved.site_provider_id == identifier and not saved.active and saved.enabled
    assert not saved.base_url and not saved.encrypted_api_key and saved.key == f"shared-{identifier}"
    usage = db.scalar(select(UsageEvent).where(UsageEvent.provider_id == binding))
    assert usage.credits == 4 and usage.policy_snapshot == snapshot
    message = db.get(ChatMessage, message_id)
    assert message.provider_id == binding and message.content == "历史回答"
    assert thinking.provider_id == identifier and thinking.result == {"completed": True}
    assert image.model_id == identifier and image.encrypted_credentials == ""
    assert image.snapshot == {"historical_price": "4"} and image.outputs == [{"encrypted_data": "old-output"}]


@pytest.mark.parametrize(("dependency", "code"), [
    ("site_default", "site_default"), ("legacy_image_default", "image_generate_default"),
    ("account_policy", "account_allowlist"), ("legacy_price", "legacy_prices"),
    ("active_binding", "workspace_binding"),
])
def test_delete_preserves_unconfirmed_reference(site, dependency, code):
    client, db, _ = site
    mapping, row, account, config = _bound_mapping(site)
    identifier = row.id
    version = _disable(client, mapping)
    binding = db.get(LLMProviderConfig, UUID(config.provider_id))
    if dependency == "site_default":
        db.get(ModelBillingSettings, 1).default_provider_id = identifier
    elif dependency == "legacy_image_default":
        db.add(ImageModelSettings(id=1, generate_model_id=row.model_id, generate_legacy_mapping_id=identifier))
    elif dependency == "account_policy":
        db.add(UserModelPolicy(user_id=account, available_models=[str(identifier)]))
    elif dependency == "legacy_price":
        row.legacy_prices = {"llm_input_tokens": {"credits_per_unit": "3"}}
    else:
        binding.active = True
    db.commit()
    response = _delete(client, "model-mappings", identifier, version)
    assert response.status_code == 409 and "预览" in response.json()["detail"], response.text
    preview = client.post(f"/site/admin/model-mappings/{identifier}/removal-preview", json={"version": version})
    assert preview.status_code == 200, preview.text
    assert preview.json()["impacts"] == [{"code": code, "count": 1}]
    assert not preview.json()["blockers"] and preview.json()["preview_token"]
    db.refresh(binding)
    assert binding.site_provider_id == identifier and binding.enabled
    assert db.get(SiteModelProvider, identifier) is not None


@pytest.mark.parametrize("dependency", ["conversation", "metered", "legacy_meter", "embedding_index", "embedding_job",
                                       "rerank", "rerank_fallback", "image_fallback", "image_running", "image_saving",
                                       "image_unknown", "thinking_running"])
def test_delete_blocks_actual_in_flight_or_vector_reference_until_it_is_released(site, dependency):
    client, db, _ = site
    mapping, row, account, config = _bound_mapping(site)
    identifier = row.id
    version = _disable(client, mapping)
    if dependency == "conversation":
        conversation = Conversation(account_id=account)
        db.add(conversation)
        db.flush()
        reference = enqueue(db, conversation.id, None, uuid4(), Access(account, "session"), 0, config)
    elif dependency == "metered":
        reference = ModelUsageRequest(request_id=uuid4(), account_id=account,
                                      billing_context={"model_provider_id": config.provider_id})
    elif dependency == "legacy_meter":
        reference = BillingSnapshot(account_id=account, request_id=uuid4(), event_key="model",
                                    context={"model_provider_id": config.provider_id})
    elif dependency == "rerank":
        reference = BillingSnapshot(account_id=account, request_id=uuid4(), event_key="rerank",
                                    context={"prices": {"rerank": {"mapping_id": str(identifier)}}})
    elif dependency == "rerank_fallback":
        reference = BillingSnapshot(account_id=account, request_id=uuid4(), event_key="rerank",
                                    context={"rerank_candidate_mapping_ids": [str(uuid4()), str(identifier)]})
    elif dependency == "thinking_running":
        reference = ThinkingTest(request_id=uuid4(), account_id=account, actor_user_id=account, provider_id=identifier,
                                 version=version, thinking_version=1)
    elif dependency == "image_fallback":
        primary = provider(client, "primary")
        reference = ImageTask(account_id=account, actor_user_id=account, model_id=UUID(primary["id"]),
                              session_hash="session", idempotency_key="queued", content_hash="digest", payload={},
                              snapshot={"candidates": [{"mapping_id": str(identifier)}]},
                              encrypted_credentials="", held_credits=0)
    elif dependency.startswith("image_"):
        reference = ImageTask(account_id=account, actor_user_id=account, model_id=identifier,
                              session_hash="session", idempotency_key="in-flight", content_hash="digest", payload={},
                              snapshot={}, encrypted_credentials="must-remain-until-terminal", held_credits=0,
                              status=dependency.removeprefix("image_"))
    else:
        library = KnowledgeBase(account_id=account, name="示例")
        db.add(library)
        db.flush()
        document = Document(knowledge_base_id=library.id, filename="example.txt", content_type="text/plain",
                            object_key="example", content_hash="digest", size_bytes=1, status=DocumentStatus.READY)
        db.add(document)
        db.flush()
        space = {"type": "managed", "mapping_id": str(identifier)}
        if dependency == "embedding_index":
            document.embedding_space = space
            reference = document
        else:
            reference = IngestionJob(document_id=document.id, embedding_target=space, state=JobState.RUNNING)
    db.add(reference)
    db.commit()
    response = _delete(client, "model-mappings", identifier, version)
    assert response.status_code == 409 and "在途任务或现有向量索引" in response.json()["detail"], response.text
    if dependency in ("image_running", "image_saving", "image_unknown"):
        assert reference.encrypted_credentials == "must-remain-until-terminal"
    if dependency == "embedding_index":
        reference.is_active = False
    elif dependency == "embedding_job":
        reference.state = JobState.SUCCEEDED
    else:
        reference.status = {"metered": "pending", "legacy_meter": "complete", "rerank": "complete",
                            "rerank_fallback": "complete"}.get(dependency, "completed")
    db.commit()
    response = _delete(client, "model-mappings", identifier, version)
    assert response.status_code == 204, response.text


@pytest.mark.parametrize("fallback", [False, True])
def test_queued_conversation_only_protects_its_frozen_mappings(site, fallback):
    client, db, _ = site
    primary = provider(client, "primary")
    mapping, row, account, config = _bound_mapping(site)
    primary_row = db.get(SiteModelProvider, UUID(primary["id"]))
    primary_row.model_id = row.model_id
    primary_row.priority = row.priority + 1
    db.commit()
    primary_config = request_chat_config(db, account, row.model_id)
    assert primary_config.site_provider_id == primary["id"]
    assert [item.site_provider_id for item in primary_config.fallback_configs] == [config.site_provider_id]
    conversation = Conversation(account_id=account)
    db.add(conversation)
    db.flush()
    enqueue(db, conversation.id, None, uuid4(), Access(account, "session"), 0,
            primary_config if fallback else replace(primary_config, fallback_configs=()))
    db.commit()

    version = _disable(client, mapping)
    response = _delete(client, "model-mappings", mapping["id"], version)
    assert response.status_code == (409 if fallback else 204), response.text
    assert db.get(SiteModelProvider, UUID(primary["id"])) is not None


def test_unused_enabled_mapping_still_deletes_without_disabling(site):
    client, db, _ = site
    mapping = provider(client)
    response = _delete(client, "model-mappings", mapping["id"], mapping["version"])
    assert response.status_code == 204, response.text
    assert db.get(SiteModelProvider, UUID(mapping["id"])) is None


def test_archive_failure_rolls_back_credentials_and_delete_audit(site, monkeypatch):
    client, db, _ = site
    mapping, row, account, config = _bound_mapping(site)
    version = _disable(client, mapping)
    identifier = row.id
    task = ImageTask(account_id=account, actor_user_id=account, model_id=identifier, session_hash="session",
                     idempotency_key="historical", content_hash="digest", status="completed", payload={},
                     snapshot={}, encrypted_credentials="keep-on-rollback", held_credits=0, settled=True)
    db.add(task)
    db.commit()
    record = shared_providers.record

    def fail_after_flush(db, *args, **kwargs):
        record(db, *args, **kwargs)
        if args[1] == "models.deleted":
            db.flush()
            raise RuntimeError("archive failed")

    monkeypatch.setattr(shared_providers, "record", fail_after_flush)
    with pytest.raises(RuntimeError, match="archive failed"):
        _delete(client, "model-mappings", identifier, version)
    saved = db.get(LLMProviderConfig, UUID(config.provider_id))
    assert saved.site_provider_id == identifier and saved.enabled
    assert db.get(SiteModelProvider, identifier) is not None
    assert task.encrypted_credentials == "keep-on-rollback"
    assert db.scalar(select(SiteAuditEvent.id).where(SiteAuditEvent.action == "models.deleted")) is None


def test_postgres_image_admission_serializes_with_archive():
    url = os.environ.get("SUPPLIER_NATIVE_PG_TEST_URL")
    if not url:
        pytest.skip("requires SUPPLIER_NATIVE_PG_TEST_URL for a disposable native PostgreSQL database")
    if not (make_url(url).database or "").startswith("rag_auth_test_"):
        pytest.fail("refusing non-test database")
    from app.models import CatalogModel

    engine = create_engine(url, pool_size=2)
    try:
        with Session(engine) as admission, ThreadPoolExecutor(max_workers=1) as pool:
            user = User(name="Archive test", email=f"supplier-archive-{uuid4()}@example.com", password_hash="unused")
            connection = ModelConnection(name="Archive test", base_url="https://supplier.example/v1", encrypted_api_key="")
            admission.add_all([user, connection])
            admission.flush()
            row = SiteModelProvider(key=f"archive-test-{uuid4()}", name="Archive test", model="archive-test",
                                   connection_id=connection.id, catalog_model=CatalogModel(name="Archive test"))
            admission.add(row)
            admission.commit()
            user_id, mapping_id, version = user.id, row.id, row.version
            assert admission.get(ModelBillingSettings, 1) is not None
            lock_model_admission(admission)
            admission_pid = admission.scalar(text("SELECT pg_backend_pid()"))
            archiver_pid = Queue(maxsize=1)

            def archive():
                with Session(engine) as db:
                    db.execute(text("SET LOCAL lock_timeout = '5s'"))
                    archiver_pid.put(db.scalar(text("SELECT pg_backend_pid()")))
                    try:
                        shared_providers.delete_global(mapping_id, shared_providers.RemovalInput(version=version),
                                                       db, db.get(User, user_id))
                    except HTTPException as exc:
                        return exc.status_code
                    return 204

            pending = pool.submit(archive)
            try:
                pid = archiver_pid.get(timeout=5)
                deadline = monotonic() + 3
                blocking = text("SELECT :admission = ANY(pg_blocking_pids(:archiver))")
                while not admission.scalar(blocking, {"admission": admission_pid, "archiver": pid}):
                    assert not pending.done() and monotonic() < deadline, "归档没有等待准入锁"
                    sleep(0.025)
                admission.add(ImageTask(account_id=user_id, actor_user_id=user_id, model_id=mapping_id,
                                        session_hash="fixture", idempotency_key=str(uuid4()), content_hash="digest",
                                        payload={}, snapshot={}, encrypted_credentials="", held_credits=0))
                admission.commit()
            finally:
                admission.rollback()
            assert pending.result(timeout=10) == 409
            assert admission.get(SiteModelProvider, mapping_id) is not None
    finally:
        engine.dispose()
