"""仅在隔离合成数据上验证目录重置及 PostgreSQL 事务约束。"""

import json
import os
from datetime import timedelta
from uuid import uuid4

from cryptography.fernet import Fernet
from fastapi import HTTPException
from pydantic import SecretStr
import pytest
from sqlalchemy import create_engine, event, func, select, text
from sqlalchemy.engine import make_url

from app.identity.auth import Access, now
from app.infra.db import Base, sessionmaker
from app.integrations import mcp_client
from app.knowledge.ingestion.embedding_space import canonical_space, managed_route, space_key
from app.knowledge.retrieval import retrieve_knowledge_base
from app.model_catalog import catalog_reset, providers
from app.model_catalog.routing import public_models, resolve_candidates
from app.models import (
    AgentToolExecution, BillingSnapshot, CatalogModel, CatalogModelSource, ChatMessage, Chunk, ContextOperation,
    Conversation, ConversationExecution, ConversationTitleTask, CreditLedgerEntry, Document, DocumentStatus,
    EmbeddingStatus, ImageModelSettings, ImageTask, IngestionJob, JobState, KnowledgeBase, KnowledgeBaseStatus,
    LLMProviderConfig, LoginSession, ModelBillingSettings, ModelConnection, ModelUsageRequest, SearchModelSettings,
    SiteAuditEvent, SiteModelProvider, SiteSearchSettings, ThinkingTest, UsageEvent, UsagePolicy, User, UserCreditAccount,
    UserModelPolicy,
)


SECRET = b"synthetic-reset-test-key"
TARGET = {"database": "synthetic"}
SUPPLIER_KEY = "synthetic-site-supplier-credential"
USER_CONTENT = {"api_key": "user-owned-value"}


@pytest.fixture
def encryption(monkeypatch):
    config = mcp_client.get_settings().model_copy(update={
        "mcp_credential_key": SecretStr(Fernet.generate_key().decode()),
    })
    monkeypatch.setattr(mcp_client, "get_settings", lambda: config)


@pytest.fixture
def memory():
    engine = create_engine("sqlite://")

    @event.listens_for(engine, "connect")
    def fk(connection, _):
        connection.execute("PRAGMA foreign_keys = ON")

    Base.metadata.create_all(engine)
    try:
        yield sessionmaker(bind=engine)
    finally:
        engine.dispose()


def run_memory(factory, confirm=None, *, target=TARGET):
    with factory.begin() as db:
        return catalog_reset._reset(db, secret=SECRET, target=target, confirm=confirm)


def new_catalog(db, *, key="synthetic:one"):
    catalog = CatalogModel(name="Synthetic standard", model_key=key, source_key="test/source-one",
        canonical_model_id="test/one", capabilities=["embedding"], source_metadata={"source": "models.dev"},
        technical_parameters={"context_capacity": 8192},
        prices={"embedding": {"unit": "tokens", "unit_size": 1, "credits_per_unit": "0.01"}})
    connection = ModelConnection(name="Synthetic supplier", encrypted_api_key=SUPPLIER_KEY,
        base_url="https://example.invalid/v1", website_url="https://example.invalid", api_protocol="openai_embeddings")
    db.add_all([catalog, connection]); db.flush()
    mapping = SiteModelProvider(name="Synthetic line", model="same-upstream", key="same-mapping-key",
        enabled=True, connection_id=connection.id, model_id=catalog.id, capabilities=["embedding"],
        embedding_revision="same-revision", embedding_dimension=2,
        technical_parameters={"context_capacity": 8192})
    source = CatalogModelSource(model_id=catalog.id, source="models.dev", source_key="test/source-one",
        source_metadata={"source": "models.dev"}, parameter_baseline={"context_capacity": 8192})
    db.add_all([mapping, source]); db.flush()
    return catalog, connection, mapping, source


def seed(factory):
    with factory.begin() as db:
        user = User(email="reset@example.invalid", name="Synthetic restricted user")
        unrestricted = User(email="unrestricted@example.invalid", name="Synthetic unrestricted user")
        db.add_all([user, unrestricted]); db.flush()
        model, connection, mapping, source = new_catalog(db)
        binding = LLMProviderConfig(account_id=user.id, site_provider_id=mapping.id, key="shared-synthetic",
            name="Synthetic managed binding", base_url=connection.base_url, model=mapping.model,
            encrypted_api_key=SUPPLIER_KEY, enabled=True, active=True)
        personal = LLMProviderConfig(account_id=user.id, key="personal-synthetic", name="Synthetic personal config",
            base_url="https://personal.example.invalid", model="personal", encrypted_api_key="synthetic-user-credential",
            enabled=True, active=True)
        conversation = Conversation(account_id=user.id, owner_id=user.id)
        library = KnowledgeBase(account_id=user.id, owner_id=user.id, name="Synthetic library",
            status=KnowledgeBaseStatus.READY)
        db.add_all([binding, personal, conversation, library]); db.flush()
        document_space = canonical_space({"model_id": str(model.id), "mapping_id": str(mapping.id),
            "connection_id": str(connection.id), "upstream_model": mapping.model, "dimension": 2,
            "revision": mapping.embedding_revision})
        document = Document(knowledge_base_id=library.id, filename="example.txt", content_type="text/plain",
            size_bytes=19, object_key="synthetic/example.txt", content_hash="example", status=DocumentStatus.READY,
            embedding_space=document_space, embedding_space_key=space_key(document_space))
        message = ChatMessage(conversation_id=conversation.id, sequence=1, role="assistant", content="保留已有回答",
            catalog_model_id=model.id, provider_id=binding.id, provider_name=mapping.name,
            model=model.name, citations=[{"ref": "example"}], tool_events=[USER_CONTENT])
        db.add_all([document, message]); db.flush()

        config = {"provider_id": str(binding.id), "site_provider_id": str(mapping.id), "api_key": SUPPLIER_KEY,
            "fallback_configs": [{"provider_id": str(personal.id), "api_key": "synthetic-user-credential"},
                                 {"catalog_model_id": str(model.id), "api_key": SUPPLIER_KEY}]}
        payload = {"config": config, "steering": {"x": {"status": "accepted", "block": USER_CONTENT}},
                   "search": {"api_key": "search-owned-value"}}
        execution = ConversationExecution(conversation_id=conversation.id, message_id=message.id,
            request_id=uuid4(), status="completed", encrypted_payload=mcp_client.encrypt_headers({"payload": json.dumps(payload)}))
        image = ImageTask(id=uuid4(), account_id=user.id, actor_user_id=user.id, model_id=mapping.id, session_hash="synthetic",
            idempotency_key="synthetic-image", content_hash="synthetic", status="save_failed", payload={"count": 1},
            snapshot={"standard_model_id": str(model.id)}, encrypted_credentials=SUPPLIER_KEY, held_credits=2,
            charged_credits=2, settled=True, usage={"generated": 1},
            outputs=[{"encrypted_data": "synthetic-encrypted-image-bytes", "size": 123, "mime": "image/png"}])
        debt = ModelUsageRequest(request_id=uuid4(), account_id=user.id, status="pending", credits=2,
            formula_version="catalog_usage_v1", billing_context={"usage": {"model_id": str(model.id)}})
        period = {"price": "2", "model_id": str(model.id)}
        bill = BillingSnapshot(account_id=user.id, request_id=image.id, event_key="image", status="complete",
            context=period)
        event_row = UsageEvent(account_id=user.id, provider_id=binding.id, provider_key=binding.key,
            request_id=debt.request_id, capability="llm_input_tokens", units=200, credits=2, policy_version=1,
            policy_snapshot=period, idempotency_key="synthetic-usage")
        user_policy = UserModelPolicy(user_id=user.id, available_models=[str(model.id), str(mapping.id)],
            default_model=str(model.id), billing_multiplier_percent=75)
        billing_settings = ModelBillingSettings(id=1, default_provider_id=mapping.id, enabled=True,
            shared_pricing_enabled=True, template={"llm_input_tokens": {"old": 1}, "ocr_pages": {"keep": 1}})
        db.add_all([execution, image, debt, bill, event_row, user_policy, billing_settings,
            SiteSearchSettings(id=1, encrypted_api_key="synthetic-search-credential"),
            LoginSession(token_hash="synthetic-login", user_id=user.id, csrf_token="synthetic-csrf",
                expires_at=now() + timedelta(hours=1)),
            UserCreditAccount(user_id=user.id, balance=17, lifetime_spent=2, lifetime_granted=19),
            CreditLedgerEntry(account_id=user.id, amount=-2, balance_after=17, kind="usage_settlement",
                idempotency_key="synthetic-settlement", metadata_json=period),
            ImageModelSettings(id=1, generate_model_id=model.id, edit_model_id=model.id,
                generate_legacy_mapping_id=mapping.id, edit_legacy_mapping_id=mapping.id),
            SearchModelSettings(id=1, embedding_model_id=model.id, rerank_model_id=model.id),
            UsagePolicy(account_id=user.id, provider_id=binding.id, capability="llm_input_tokens",
                unit="tokens", credits_per_unit=1),
            UsagePolicy(account_id=user.id, provider_id=personal.id, capability="llm_input_tokens",
                unit="tokens", credits_per_unit=1),
            Chunk(document_id=document.id, ordinal=0, text="kept text", token_count=2, content_hash="example",
                char_start=0, char_end=9, embedding_status=EmbeddingStatus.READY, catalog_embedding=[0.1, 0.9]),
        ])
        db.flush()
        # 历史轮次快照通常保留 running 状态；已结束的根请求不能被误判为在途。
        db.add_all([BillingSnapshot(account_id=user.id, request_id=execution.request_id, event_key=key,
            status=status, context={}) for key, status in (("model", "complete"), ("model:0", "running"))])
        db.add(ThinkingTest(request_id=uuid4(), actor_user_id=user.id, account_id=user.id,
            provider_id=mapping.id, version=1, thinking_version=1, status="completed", result={"kept": True}))
        db.add(AgentToolExecution(id=uuid4(), conversation_id=conversation.id, request_id=execution.request_id,
            model_item_id=uuid4(), call_id="history", name="synthetic", status="completed",
            encrypted_result=mcp_client.encrypt_headers({"result": json.dumps(USER_CONTENT)})))
        return {row.__tablename__: row.id for row in (
            user, model, connection, mapping, source, binding, conversation, library, document, message, image, bill,
        )} | {"unrestricted": unrestricted.id, "personal": personal.id, "execution": execution.request_id,
              "debt": debt.request_id, "period": period, "space": document_space, "image_updated_at": image.updated_at}


def test_preview_reset_preserves_history_and_never_reuses_vector_space(memory, encryption, monkeypatch):
    ids = seed(memory)
    preview = run_memory(memory)
    assert not preview["changed"] and preview["status"] == "preview" and not preview["blockers"]
    assert preview["preserved_managed_document_indexes"] == 1
    assert preview["counts"]["conversation_execution_credentials"] == 1
    assert SUPPLIER_KEY not in json.dumps(preview)
    with memory() as db:
        assert db.get(ModelConnection, ids["model_connections"]).encrypted_api_key == SUPPLIER_KEY
        assert db.scalar(select(func.count()).select_from(SiteAuditEvent)) == 0

    result = run_memory(memory, preview["confirmation"])
    assert result["changed"] and result["counts"] == preview["counts"]
    assert run_memory(memory, preview["confirmation"])["status"] == "already_empty"
    assert run_memory(memory)["confirmation"] is None
    with memory.begin() as db:
        model_id = ids["catalog_models"]
        mapping_id = ids["site_model_providers"]
        user = ids["users"]
        assert db.get(CatalogModel, model_id).model_key == "synthetic:one"
        assert db.get(CatalogModel, model_id).prices == {}
        assert db.get(CatalogModelSource, ids["catalog_model_sources"]).retired_at is not None
        assert db.get(ModelConnection, ids["model_connections"]) is None
        connection = db.get(ModelConnection, ids["model_connections"], execution_options={"include_deleted": True})
        assert not connection.encrypted_api_key and not connection.base_url and not connection.website_url
        assert db.get(SiteModelProvider, mapping_id) is None
        assert db.get(ModelBillingSettings, 1).template == {"ocr_pages": {"keep": 1}}
        assert db.get(ModelBillingSettings, 1).default_provider_id is None
        assert db.get(ModelBillingSettings, 1).enabled
        assert db.get(SearchModelSettings, 1).embedding_model_id is None
        assert db.get(SearchModelSettings, 1).rerank_model_id is None
        assert db.get(ImageModelSettings, 1).generate_model_id is None
        assert db.get(ImageModelSettings, 1).edit_legacy_mapping_id is None
        assert db.get(SiteSearchSettings, 1).encrypted_api_key == "synthetic-search-credential"
        assert db.get(LLMProviderConfig, ids["personal"]).encrypted_api_key == "synthetic-user-credential"
        assert db.get(LLMProviderConfig, ids["llm_provider_configs"]).encrypted_api_key == ""
        assert db.scalar(select(UsagePolicy.provider_id)) == ids["personal"]
        assert db.get(UserModelPolicy, user).available_models == [str(model_id), str(mapping_id)]
        assert db.get(UserModelPolicy, user).default_model is None
        assert db.get(UserModelPolicy, user).billing_multiplier_percent == 75
        assert db.get(UserModelPolicy, ids["unrestricted"]) is None
        assert db.get(BillingSnapshot, ids["billing_snapshots"]).context == ids["period"]
        assert db.get(ModelUsageRequest, ids["debt"]).status == "pending"
        assert db.get(UserCreditAccount, user).balance == 17
        assert db.scalar(select(CreditLedgerEntry.metadata_json)) == ids["period"]
        assert db.scalar(select(UsageEvent.policy_snapshot)) == ids["period"]
        assert db.scalar(select(ThinkingTest.result)) == {"kept": True}
        image = db.get(ImageTask, ids["image_tasks"])
        assert image.encrypted_credentials == "" and image.model_id == mapping_id
        assert image.updated_at == ids["image_updated_at"] and image.charged_credits == 2
        assert image.outputs[0]["encrypted_data"] == "synthetic-encrypted-image-bytes"
        assert image.usage == {"generated": 1} and image.status == "save_failed"
        message = db.get(ChatMessage, ids["chat_messages"])
        assert message.catalog_model.id == model_id and message.provider.name == "Synthetic managed binding"
        assert message.content == "保留已有回答" and message.tool_events == [USER_CONTENT]
        assert message.citations == [{"ref": "example"}]
        execution = db.get(ConversationExecution, ids["execution"])
        data = json.loads(mcp_client.decrypt_headers(execution.encrypted_payload)["payload"])
        assert "api_key" not in data["config"] and "api_key" not in data["config"]["fallback_configs"][1]
        assert data["config"]["fallback_configs"][0]["api_key"] == "synthetic-user-credential"
        assert data["search"] == {"api_key": "search-owned-value"}
        assert data["steering"]["x"]["block"] == USER_CONTENT
        encrypted_tool = db.scalar(select(AgentToolExecution.encrypted_result))
        assert json.loads(mcp_client.decrypt_headers(encrypted_tool)["result"]) == USER_CONTENT
        audit = db.scalar(select(SiteAuditEvent).where(SiteAuditEvent.action == catalog_reset.AUDIT_ACTION))
        assert audit.target_id == preview["confirmation"] and audit.details["fields"] == result["counts"]
        assert SUPPLIER_KEY not in json.dumps(audit.details)
        assert public_models(db, user)["models"] == []

        # 可按相同标识重建公开模型，但新线路不继承旧向量空间。
        replacement, replacement_conn, replacement_mapping, replacement_source = new_catalog(db)
        assert (replacement.id, replacement_conn.id, replacement_mapping.id, replacement_source.id) != (
            model_id, ids["model_connections"], mapping_id, ids["catalog_model_sources"])
        monkeypatch.setattr(providers, "_decrypt_api_key", lambda _: "synthetic-fresh-key")
        db.get(SearchModelSettings, 1).embedding_model_id = replacement.id
        db.flush()
        _, new_space = managed_route(db, user)
        assert new_space["dimension"] == ids["space"]["dimension"]
        assert space_key(new_space) != space_key(ids["space"])
        with pytest.raises(HTTPException) as old_model:
            resolve_candidates(db, account_id=user, model_id=model_id, capability="embedding", platform=True)
        assert old_model.value.status_code == 404
        with pytest.raises(HTTPException) as old_space:
            managed_route(db, user, ids["space"])
        assert old_space.value.status_code == 409
        assert resolve_candidates(db, account_id=user, model_id=replacement.id,
                                  capability="embedding")[0].mapping_id == replacement_mapping.id
        assert len(public_models(db, user)["models"]) == 1
        assert len(public_models(db, ids["unrestricted"])["models"]) == 1

    with memory() as db:
        # 实际检索降级到词法；较新的同名向量提供方不接收旧空间查询。
        def no_upstream(*_):
            pytest.fail("old vector space must not invoke a replacement provider")

        monkeypatch.setattr("app.knowledge.retrieval.OpenAICompatibleEmbeddingProvider.embed_texts", no_upstream)
        retrieved = retrieve_knowledge_base(ids["knowledge_bases"], "kept", db, Access(ids["users"], "synthetic-login"))
        assert retrieved.trace.retrieval_mode == "bm25_fallback" and retrieved.results[0].chunk.text == "kept text"
        document = db.get(Document, ids["documents"])
        assert document.embedding_space == ids["space"] and document.embedding_space_key == space_key(ids["space"])
        assert list(document.chunks[0].catalog_embedding) == pytest.approx([0.1, 0.9])
    with pytest.raises(catalog_reset.ResetRefused, match="重新预检"):
        run_memory(memory, preview["confirmation"])
    assert run_memory(memory)["confirmation"] != preview["confirmation"]


def test_same_count_mutation_or_different_target_invalidates_confirmation(memory):
    with memory.begin() as db:
        _, connection, _, _ = new_catalog(db)
        identifier = connection.id
    first = run_memory(memory)
    with pytest.raises(catalog_reset.ResetRefused, match="重新预检"):
        run_memory(memory, first["confirmation"], target={"database": "another"})
    with memory.begin() as db:
        # 绕开应用版本维护，仍必须检测实际配置变化。
        db.get(ModelConnection, identifier).encrypted_api_key = "synthetic-rotated-ciphertext"
    second = run_memory(memory)
    assert first["counts"] == second["counts"] and first["confirmation"] != second["confirmation"]
    with pytest.raises(catalog_reset.ResetRefused, match="重新预检"):
        run_memory(memory, first["confirmation"])
    with memory() as db:
        assert db.get(ModelConnection, identifier).encrypted_api_key == "synthetic-rotated-ciphertext"
    assert run_memory(memory, second["confirmation"])["changed"]


@pytest.mark.parametrize("kind", ["active_conversations", "conversation_executions", "conversation_title_tasks",
    "context_operations", "image_tasks", "unsettled_image", "ingestion_jobs", "model_usage_requests",
    "billing_snapshots", "thinking_tests", "paid_probes"])
def test_inflight_work_refuses_confirmed_reset(memory, encryption, kind):
    ids = seed(memory)
    preview = run_memory(memory)
    with memory.begin() as db:
        conversation_id = ids["conversations"]
        execution = db.get(ConversationExecution, ids["execution"])
        if kind == "active_conversations":
            db.get(Conversation, conversation_id).active_request_id = ids["execution"]
        elif kind == "conversation_executions":
            execution.status = "queued"
        elif kind == "conversation_title_tasks":
            db.add(ConversationTitleTask(conversation_id=conversation_id, request_id=execution.request_id))
        elif kind == "context_operations":
            db.add(ContextOperation(conversation_id=conversation_id, request_id=uuid4()))
        elif kind == "image_tasks":
            db.get(ImageTask, ids["image_tasks"]).status = "saving"
        elif kind == "unsettled_image":
            image = db.get(ImageTask, ids["image_tasks"])
            image.status, image.settled = "uncertain", False
        elif kind == "ingestion_jobs":
            db.add(IngestionJob(document_id=ids["documents"], state=JobState.QUEUED))
        elif kind == "model_usage_requests":
            db.get(ModelUsageRequest, ids["debt"]).status = "running"
        elif kind == "billing_snapshots":
            db.get(BillingSnapshot, ids["billing_snapshots"]).status = "running"
        elif kind == "thinking_tests":
            db.scalar(select(ThinkingTest)).status = "running"
        elif kind == "paid_probes":
            db.add(SiteAuditEvent(action="models.probe_started", target_type="model_probe", target_id=str(uuid4()),
                result="pending"))
    blocker = "image_tasks" if kind == "unsettled_image" else kind
    assert run_memory(memory)["confirmation"] is None
    result = run_memory(memory, preview["confirmation"])
    assert not result["changed"] and result["blockers"] == {blocker: 1}
    with memory() as db:
        assert db.get(ModelConnection, ids["model_connections"]).encrypted_api_key == SUPPLIER_KEY
        assert db.scalar(select(func.count()).select_from(SiteAuditEvent).where(
            SiteAuditEvent.action == catalog_reset.AUDIT_ACTION)) == 0


def test_unreadable_payload_and_failed_audit_leave_configuration_unchanged(memory, encryption, monkeypatch):
    ids = seed(memory)
    with memory.begin() as db:
        execution = db.get(ConversationExecution, ids["execution"])
        good = execution.encrypted_payload
        execution.encrypted_payload = "unreadable-synthetic-history"
    with pytest.raises(catalog_reset.ResetRefused, match="无法检查历史对话执行凭据"):
        run_memory(memory)
    with memory.begin() as db:
        db.get(ConversationExecution, ids["execution"]).encrypted_payload = good

    def error(*_args, **_kwargs):
        raise RuntimeError("synthetic audit failure")

    monkeypatch.setattr(catalog_reset, "record", error)
    with pytest.raises(RuntimeError, match="synthetic audit failure"):
        run_memory(memory, run_memory(memory)["confirmation"])
    with memory() as db:
        assert db.get(ModelConnection, ids["model_connections"]).encrypted_api_key == SUPPLIER_KEY
        assert db.get(ConversationExecution, ids["execution"]).encrypted_payload == good
        assert db.get(ImageTask, ids["image_tasks"]).encrypted_credentials == SUPPLIER_KEY
        assert db.get(ModelBillingSettings, 1).default_provider_id == ids["site_model_providers"]


def test_cli_preview_is_default_and_confirmation_requires_offline(monkeypatch, capsys):
    calls = []
    config = mcp_client.get_settings().model_copy(update={"site_config_encryption_key": SecretStr("synthetic")})
    monkeypatch.setattr(catalog_reset, "get_settings", lambda: config)
    monkeypatch.setattr(catalog_reset, "run", lambda _factory, **kw: calls.append(kw) or {"blockers": {}})
    assert catalog_reset.main([]) == 0 and json.loads(capsys.readouterr().out) == {"blockers": {}}
    assert calls == [{"secret": b"synthetic", "confirm": None, "offline": False}]
    with pytest.raises(SystemExit) as rejected:
        catalog_reset.main(["--confirm", "a" * 64])
    assert rejected.value.code == 2 and len(calls) == 1
    assert catalog_reset.main(["--offline", "--confirm", "a" * 64]) == 0
    assert calls[-1]["confirm"] == "a" * 64 and calls[-1]["offline"]


@pytest.fixture
def postgres():
    configured = os.getenv("CATALOG_RESET_TEST_DATABASE_URL")
    if configured is None and os.getenv("GITHUB_ACTIONS") == "true":
        configured = os.getenv("TEST_DATABASE_URL")
    if configured is None:
        pytest.skip("requires an explicitly disposable PostgreSQL with pgvector")
    url = make_url(configured)
    in_ci = os.getenv("GITHUB_ACTIONS") == "true" and configured == os.getenv("TEST_DATABASE_URL")
    if url.get_backend_name() != "postgresql" or not (
            (url.database or "").startswith("rag_auth_test_") or
            (in_ci and url.host == "127.0.0.1" and url.database == "rag")):
        pytest.fail("refusing non-test PostgreSQL")

    schema = f"catalog_reset_test_{uuid4().hex}"
    engine = create_engine(url)
    with engine.begin() as conn:
        assert conn.scalar(text("SELECT 1 FROM pg_extension WHERE extname='vector'")) == 1
        conn.execute(text(f'CREATE SCHEMA "{schema}"'))
        # 明确限定全部 DDL 到随机 schema；public 仅为 pgvector 类型提供命名空间。
        conn.execute(text(f'SET LOCAL search_path TO "{schema}", public'))
        # 指定的业务表及 FK 均创建在空 schema，同名现有表不能满足此用例。
        Base.metadata.create_all(conn, checkfirst=False)
    try:
        with engine.begin() as conn:
            tables = set(conn.scalars(text("SELECT tablename FROM pg_tables WHERE schemaname=:s"), {"s": schema}))
            assert set(catalog_reset._LOCK_TABLES) <= tables
        isolated = create_engine(url, connect_args={"options": f'-c search_path={schema},public'})
        try:
            yield sessionmaker(bind=isolated), schema
        finally:
            isolated.dispose()
    finally:
        with engine.begin() as conn:
            assert schema.startswith("catalog_reset_test_")
            conn.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
            assert conn.scalar(text("SELECT 1 FROM pg_namespace WHERE nspname=:s"), {"s": schema}) is None
        engine.dispose()


def test_postgres_preview_is_read_only_lock_is_nowait_and_commit_preserves_data(postgres, encryption, monkeypatch):
    factory, schema = postgres
    ids = seed(factory)
    original_reset = catalog_reset._reset

    def assert_transaction(db, **kwargs):
        readonly = kwargs["confirm"] is None
        assert db.scalar(text("SHOW transaction_read_only")) == ("on" if readonly else "off")
        assert db.scalar(text("SELECT current_schema()")) == schema
        assert "public" not in db.scalar(text("SHOW search_path"))
        return original_reset(db, **kwargs)

    monkeypatch.setattr(catalog_reset, "_reset", assert_transaction)
    preview = catalog_reset.run(factory, secret=SECRET)
    assert preview["target"]["schema"] == schema and preview["confirmation"] and not preview["changed"]
    with factory.begin() as writer:
        writer.execute(text("UPDATE model_connections SET enabled=false"))
        with pytest.raises(catalog_reset.ResetRefused, match="仍有"):
            catalog_reset.run(factory, secret=SECRET, confirm=preview["confirmation"], offline=True)
    with pytest.raises(catalog_reset.ResetRefused, match="重新预检"):
        catalog_reset.run(factory, secret=SECRET, confirm=preview["confirmation"], offline=True)
    preview = catalog_reset.run(factory, secret=SECRET)
    result = catalog_reset.run(factory, secret=SECRET, confirm=preview["confirmation"], offline=True)
    assert result["status"] == "reset" and result["counts"] == preview["counts"]
    with factory.begin() as db:
        assert db.get(ImageTask, ids["image_tasks"]).outputs[0]["size"] == 123
        assert db.get(BillingSnapshot, ids["billing_snapshots"]).context == ids["period"]
        assert db.get(CatalogModel, ids["catalog_models"]).retired_at is not None
        assert db.get(ConversationExecution, ids["execution"]).status == "completed"
        assert db.scalar(select(func.count()).select_from(SiteAuditEvent).where(
            SiteAuditEvent.action == catalog_reset.AUDIT_ACTION)) == 1
        db.execute(text("ALTER TABLE catalog_model_sources RENAME TO catalog_model_sources_renamed"))
    with pytest.raises(catalog_reset.ResetRefused, match="所选 schema 缺少"):
        catalog_reset.run(factory, secret=SECRET)
