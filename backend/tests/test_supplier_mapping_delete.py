from dataclasses import replace
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app import main
from app.conversations.jobs import enqueue
from app.identity import auth
from app.identity.auth import Access
from app.infra.db import Base
from app.model_catalog import shared_providers
from app.model_catalog.providers import request_chat_config
from app.models import (
    BillingSnapshot, ChatMessage, Conversation, Document, DocumentStatus, ImageModelSettings, ImageTask,
    IngestionJob, JobState, KnowledgeBase, LLMProviderConfig, ModelBillingSettings, ModelConnection,
    ModelUsageRequest, SiteAuditEvent, SiteModelProvider, ThinkingTest, UsageEvent, UserModelPolicy,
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
def test_disabled_mapping_and_connection_delete_preserves_automatic_binding_and_usage(site, endpoint):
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
    # 标准模型策略不是对某一条上游线路的引用。
    db.add(UserModelPolicy(user_id=account, default_model=str(row.model_id), available_models=[str(row.model_id)]))
    db.commit()
    message_id = message.id

    response = _delete(client, endpoint, identifier, mapping["version"])
    assert response.status_code == 409 and "请先停用" in response.json()["detail"], response.text
    version = _disable(client, mapping)
    response = _delete(client, "model-connections", mapping["connection_id"], mapping["connection_version"])
    assert response.status_code == 409, response.text
    assert response.json()["detail"] == "此供应商仍有上游模型映射，请先移除这些映射再删除供应商"
    result = _delete(client, endpoint, identifier, version)
    assert result.status_code == 204, result.text
    assert _delete(client, "model-connections", mapping["connection_id"], mapping["connection_version"]).status_code == 204
    db.expire_all()
    assert db.get(SiteModelProvider, identifier) is None
    assert db.get(ModelConnection, UUID(mapping["connection_id"])) is None
    saved = db.get(LLMProviderConfig, binding)
    assert saved.site_provider_id is None and not saved.active and not saved.enabled
    assert not saved.base_url and not saved.encrypted_api_key and saved.key == f"shared-{identifier}"
    usage = db.scalar(select(UsageEvent).where(UsageEvent.provider_id == binding))
    assert usage.credits == 4 and usage.policy_snapshot == snapshot
    message = db.get(ChatMessage, message_id)
    assert message.provider_id == binding and message.content == "历史回答"


@pytest.mark.parametrize(("dependency", "reason"), [
    ("site_default", "站点固定默认"), ("legacy_image_default", "旧图片默认"),
    ("thinking_history", "思考测试"), ("image_history", "图片任务"),
    ("account_policy", "账户模型策略"), ("legacy_price", "旧售价"),
    ("active_binding", "显式绑定"), ("custom_key", "显式绑定"),
    ("private_url", "显式绑定"), ("private_key", "显式绑定"),
])
def test_delete_preserves_protected_reference(site, dependency, reason):
    client, db, _ = site
    mapping, row, account, config = _bound_mapping(site)
    identifier = row.id
    version = _disable(client, mapping)
    binding = db.get(LLMProviderConfig, UUID(config.provider_id))
    if dependency == "site_default":
        db.get(ModelBillingSettings, 1).default_provider_id = identifier
    elif dependency == "legacy_image_default":
        db.add(ImageModelSettings(id=1, generate_model_id=row.model_id, generate_legacy_mapping_id=identifier))
    elif dependency == "thinking_history":
        db.add(ThinkingTest(request_id=uuid4(), account_id=account, actor_user_id=account, provider_id=identifier,
                            version=version, thinking_version=1, status="completed"))
    elif dependency == "image_history":
        db.add(ImageTask(account_id=account, actor_user_id=account, model_id=identifier, session_hash="session",
                         idempotency_key="historical", content_hash="digest", status="completed",
                         payload={}, snapshot={}, encrypted_credentials="", held_credits=0, settled=True))
    elif dependency == "account_policy":
        db.add(UserModelPolicy(user_id=account, available_models=[str(identifier)]))
    elif dependency == "legacy_price":
        row.legacy_prices = {"llm_input_tokens": {"credits_per_unit": "3"}}
    elif dependency == "active_binding":
        binding.active = True
    elif dependency == "custom_key":
        binding.key = "legacy-environment"
    elif dependency == "private_url":
        binding.base_url = "https://private.example/v1"
    else:
        binding.encrypted_api_key = "encrypted"
    db.commit()
    response = _delete(client, "model-mappings", identifier, version)
    assert response.status_code == 409 and reason in response.json()["detail"], response.text
    db.refresh(binding)
    assert binding.site_provider_id == identifier and binding.enabled
    assert db.get(SiteModelProvider, identifier) is not None


@pytest.mark.parametrize("dependency", ["conversation", "metered", "legacy_meter", "embedding_index", "embedding_job",
                                       "rerank", "image_fallback"])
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
    elif dependency == "image_fallback":
        primary = provider(client, "primary")
        reference = ImageTask(account_id=account, actor_user_id=account, model_id=UUID(primary["id"]),
                              session_hash="session", idempotency_key="queued", content_hash="digest", payload={},
                              snapshot={"candidates": [{"mapping_id": str(identifier)}]},
                              encrypted_credentials="", held_credits=0)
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
    if dependency == "embedding_index":
        reference.is_active = False
    elif dependency == "embedding_job":
        reference.state = JobState.SUCCEEDED
    else:
        reference.status = {"metered": "pending", "legacy_meter": "complete", "rerank": "complete"}.get(
            dependency, "completed")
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


def test_foreign_key_failure_rolls_back_detach_and_delete_audit(site, monkeypatch):
    client, db, _ = site
    mapping, row, account, config = _bound_mapping(site)
    version = _disable(client, mapping)
    identifier = row.id
    record = shared_providers.record

    def insert_reference(db, *args, **kwargs):
        if args[1] == "models.deleted":
            db.add(ThinkingTest(request_id=uuid4(), actor_user_id=account, account_id=account, provider_id=identifier,
                                version=version, thinking_version=1))
            db.flush()
        return record(db, *args, **kwargs)

    monkeypatch.setattr(shared_providers, "record", insert_reference)
    response = _delete(client, "model-mappings", identifier, version)
    assert response.status_code == 409 and "仍有引用" in response.json()["detail"], response.text
    saved = db.get(LLMProviderConfig, UUID(config.provider_id))
    assert saved.site_provider_id == identifier and saved.enabled
    assert db.get(SiteModelProvider, identifier) is not None
    assert not db.scalars(select(ThinkingTest)).all()
    assert db.scalar(select(SiteAuditEvent.id).where(SiteAuditEvent.action == "models.deleted")) is None
