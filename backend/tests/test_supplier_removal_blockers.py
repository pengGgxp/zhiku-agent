from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

from app.conversations import jobs
from app.model_catalog.removal_blockers import mapping_removal_blockers
from app.models import (BillingSnapshot, Conversation, ConversationExecution, ConversationTitleTask, DocumentStatus,
                        ImageTask, IngestionJob, JobState, LLMProviderConfig, ModelCallUsage, ModelUsageRequest,
                        SiteAuditEvent, ThinkingTest, User)
from test_retrieval import retrieval_client  # noqa: F401
from test_unified_retrieval import add_library, configure, index_doc, isolated_retrieval_client  # noqa: F401


def probe(mapping, identifier, age=0, *, finished=False):
    return SiteAuditEvent(action=f"models.probe_{'finished' if finished else 'started'}", target_type="model_probe",
        target_id=str(identifier), details={"resource_id": str(mapping)},
        created_at=datetime.now(timezone.utc) - timedelta(seconds=age))


def image(account, primary, status, snapshot, *, settled=False, outputs=None):
    return ImageTask(account_id=account, actor_user_id=account, model_id=primary, session_hash="fixture",
        idempotency_key=uuid4().hex, content_hash="fixture", payload={}, status=status, snapshot=snapshot,
        encrypted_credentials="never serialize", held_credits=0, settled=settled, outputs=outputs or [])


def binding(db, account, mapping):
    row = LLMProviderConfig(account_id=account, site_provider_id=mapping, key=uuid4().hex, name="Test binding",
        base_url="", model="alias", encrypted_api_key="")
    db.add(row)
    db.flush()
    return row.id


def test_reports_all_blockers_and_only_visible_library_ids(isolated_retrieval_client, monkeypatch):
    _, db, owner = isolated_retrieval_client
    _, target = configure(db, monkeypatch, "embedding", "block-target")
    _, other = configure(db, monkeypatch, "embedding", "block-other")
    target_id, other_id = target.id, other.id
    outsider = User(email=f"outside-{uuid4().hex}@example.com", name="Private owner")
    db.add(outsider)
    db.flush()
    outside_id = outsider.id
    owned = [add_library(db, owner) for _ in range(6)]
    private = add_library(db, outside_id)
    for library in (*owned, private):
        index_doc(db, library, target, "Private document content")
    first = index_doc(db, owned[0], target, "Second document in the same library")
    space = first.embedding_space
    db.add_all([IngestionJob(document_id=first.id, embedding_target=space, state=JobState.QUEUED),
                IngestionJob(document_id=first.id, embedding_target=space, state=JobState.FAILED)])
    provider_id = binding(db, owner, target_id)
    chat_id, thumbnail_id, probe_id = uuid4(), uuid4(), uuid4()
    conversation = Conversation(account_id=owner)
    db.add(conversation)
    db.flush()
    db.add(ConversationExecution(request_id=chat_id, conversation_id=conversation.id, encrypted_payload="mock"))
    db.flush()
    db.add(ConversationTitleTask(conversation_id=conversation.id, request_id=chat_id, status="running",
                                  cost_reference={"provider_id": str(target_id)}))
    monkeypatch.setattr(jobs, "unpack", lambda _: (None, None, SimpleNamespace(site_provider_id=str(other_id),
        fallback_configs=(SimpleNamespace(site_provider_id=str(target_id)),)), None))
    chat_price = {"prices": {"llm_input_tokens": {"mapping_id": str(target_id)}},
                  "model_provider_id": str(provider_id)}
    rerank_price = {"prices": {"rerank": {"mapping_id": str(target_id)}},
                    "rerank_candidate_mapping_ids": [str(target_id)] * 2}
    rerank = BillingSnapshot(account_id=owner, request_id=uuid4(), event_key="rerank", context=rerank_price,
        created_at=datetime.now(timezone.utc) - timedelta(days=3))
    db.add_all([BillingSnapshot(account_id=owner, request_id=chat_id, event_key=key, context=chat_price)
               for key in ("model", "model:0")])
    db.add(ModelUsageRequest(request_id=chat_id, account_id=owner, billing_context=chat_price))
    db.flush()
    db.add(ModelCallUsage(request_id=chat_id, round=0, provider_id=provider_id, model="alias", prices={}))
    db.add_all([rerank, ThinkingTest(request_id=uuid4(), account_id=owner, actor_user_id=owner,
        provider_id=target_id, version=1, thinking_version=1),
        image(owner, other_id, "queued", {"candidates": [{"mapping_id": str(target_id)}] * 2}),
        probe(target_id, probe_id), probe(target_id, probe_id), probe(target_id, thumbnail_id),
        probe(target_id, thumbnail_id, finished=True), probe(target_id, uuid4(), age=1000)])
    db.commit()

    rows = mapping_removal_blockers(db, target_id, viewer_id=owner)
    assert {row["code"]: row["count"] for row in rows} == dict(active_embedding_index=8, ingestion_job=1,
        billing_snapshot=2, chat_execution=1, image_task=1, thinking_test=1, paid_probe=1, title_task=1)
    assert {row["code"]: row["library_ids"] for row in rows if "library_ids" in row} == {
        "active_embedding_index": sorted(str(library.id) for library in owned), "ingestion_job": [str(owned[0].id)]}
    assert all("library_ids" not in row for row in mapping_removal_blockers(db, target_id))
    assert all(str(private.id) not in repr(row) and "Private" not in repr(row) for row in rows)


def test_unknown_and_unparseable_are_scoped_but_terminal_history_is_not_a_blocker(isolated_retrieval_client, monkeypatch):
    _, db, owner = isolated_retrieval_client
    model, target = configure(db, monkeypatch, "rerank", "block-target")
    _, unrelated = configure(db, monkeypatch, "rerank", "block-unrelated")
    _, sibling = configure(db, monkeypatch, "rerank", "block-sibling")
    sibling.model_id = model.id
    target_id, unrelated_id, sibling_id = target.id, unrelated.id, sibling.id
    outsider = User(email=f"outsider-{uuid4().hex}@example.com", name="Private")
    db.add(outsider)
    db.flush()
    binding(db, owner, target_id)
    first, second = Conversation(account_id=owner), Conversation(account_id=outsider.id)
    db.add_all([first, second])
    db.flush()
    chat = ConversationExecution(request_id=uuid4(), conversation_id=first.id, encrypted_payload="malformed")
    other_chat = ConversationExecution(request_id=uuid4(), conversation_id=second.id, encrypted_payload="malformed")
    unknown = ThinkingTest(request_id=uuid4(), account_id=owner, actor_user_id=owner, provider_id=target_id,
        version=1, thinking_version=1, status="future-state")
    malformed = BillingSnapshot(account_id=owner, request_id=uuid4(), event_key="rerank", context={
        "model_id": str(model.id), "rerank_candidate_mapping_ids": [{"not-a-uuid": True}]})
    invalid_image = image(owner, sibling_id, "running", {"candidates": ["invalid"]})
    saving = image(owner, target_id, "saving", {}, settled=True)
    valid_saving = image(owner, target_id, "saving", {}, settled=True, outputs=[{
        "encrypted_data": "test encrypted output", "mime": "image/png", "size": 100}])
    uncertain = image(owner, target_id, "uncertain", {})
    db.add_all([chat, other_chat, unknown, malformed, invalid_image, saving, valid_saving, uncertain])
    db.flush()
    current_image_price = {"prices": {"image_generation": {"mapping_id": str(target_id)}}}
    db.add(BillingSnapshot(account_id=owner, request_id=uncertain.id, event_key="image", context=current_image_price))
    orphan = BillingSnapshot(account_id=outsider.id, request_id=uncertain.id, event_key="image", context=current_image_price)
    terminal_model_id = uuid4()
    db.add_all([orphan,
        BillingSnapshot(account_id=owner, request_id=terminal_model_id, event_key="model", status="complete", context={}),
        BillingSnapshot(account_id=owner, request_id=terminal_model_id, event_key="model:0", context={
            "prices": {"llm_input_tokens": {"mapping_id": str(target_id)}}}),
        ModelUsageRequest(account_id=owner, request_id=terminal_model_id, status="pending", billing_context={
            "model_prices": {"llm_input_tokens": {"mapping_id": str(target_id)}}}),
        image(owner, target_id, "save_failed", {"candidates": ["malformed history"]})])
    terminal_document = index_doc(db, add_library(db, owner), target, "Historical index")
    terminal_document.status = DocumentStatus.DELETED
    db.commit()

    assert mapping_removal_blockers(db, target_id) == [{"code": "unresolved_dependency", "count": 6}]
    assert mapping_removal_blockers(db, unrelated_id) == []

    chat.status, unknown.status, malformed.status, orphan.status = "failed", "interrupted", "usage_missing", "complete"
    invalid_image.status, saving.status = "cancelled", "save_failed"
    db.commit()
    assert mapping_removal_blockers(db, target_id) == []
