"""汇总归档映射前仍需保护的运行依赖，只返回计数与授权库标识。"""
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from uuid import UUID

from sqlalchemy import String, case, cast, or_, select
from sqlalchemy.orm import aliased

from app.models import (BillingSnapshot, Conversation, ConversationExecution, ConversationTitleTask, Document,
                        VideoTask, ImageTask, IngestionJob, KnowledgeBase, LLMProviderConfig, ModelCallUsage,
                        ModelUsageRequest, SiteAuditEvent, SiteModelProvider, ThinkingTest)

FINISHED_IMAGE_TASKS = ("completed", "partial", "failed", "cancelled", "uncertain", "save_failed")
FINISHED_THINKING_TESTS = ("completed", "failed", "interrupted")
FINISHED_EXECUTIONS = ("completed", "failed", "interrupted", "cancelled")
FINISHED_TITLES = ("completed", "failed", "skipped", "interrupted", "cancelled")
FINISHED_SNAPSHOTS = ("complete", "interrupted", "outcome_unknown", "rejected", "usage_missing")
# 仅付费探测沿用原有恢复窗口；不根据计费记录的时间推断其已结束。
PROBE_RECOVERY_WINDOW = timedelta(minutes=5)


def image_is_storage_only(status, settled, outputs):
    """仅已结算且有可交付结果的保存阶段不再依赖供应商。"""
    return (status == "saving" and settled and isinstance(outputs, list) and bool(outputs)
            and all(isinstance(item, dict) and (
                isinstance(item.get("resource"), dict) and bool(item["resource"].get("id"))
                or isinstance(item.get("encrypted_data"), str) and bool(item["encrypted_data"])
                and item.get("mime") in ("image/png", "image/jpeg", "image/webp")
                and type(item.get("size")) is int and item["size"] > 0
            ) for item in outputs))


def _uuid(value):
    try:
        return UUID(str(value))
    except (ValueError, TypeError):
        return None


def _dict(value):
    return value if isinstance(value, dict) else {}


def _not_finished(column, terminal):
    return or_(column.is_(None), column.notin_(terminal))


def _price_mappings(prices):
    return {_uuid(price.get("mapping_id")) for price in _dict(prices).values() if isinstance(price, dict)} - {None}


def _candidate_ids(context, key, *, mapping_objects=False):
    if key not in context:  # 旧快照没有候选列表，只使用固定主线路。
        return set(), False
    values = context[key]
    if not isinstance(values, list) or not values:
        return set(), True
    ids = {_uuid(_dict(value).get("mapping_id") if mapping_objects else value) for value in values}
    return ids - {None}, None in ids


def mapping_removal_blockers(db, mapping_id: UUID, *, viewer_id: UUID | None = None) -> list[dict]:
    """返回去重后的原因和当前管理员可见的知识库线索。

    Args:
        db: 调用者事务。最终归档须先取得供应商准入设置的排他锁。
        mapping_id: 即将归档的映射。
        viewer_id: 当前操作者；未提供时仅返回数量。
    """
    from app.conversations.jobs import unpack
    from app.integrations.mcp_client import MCPError

    mapping = db.execute(select(SiteModelProvider.model_id)
                         .where(SiteModelProvider.id == mapping_id)).one_or_none()
    if mapping is None:
        return []
    model_id = mapping.model_id
    bindings = db.execute(select(LLMProviderConfig.id, LLMProviderConfig.account_id)
                          .where(LLMProviderConfig.site_provider_id == mapping_id)).all()
    binding_ids = {row.id for row in bindings}
    accounts = {row.account_id for row in bindings}
    related_mappings = {mapping_id}
    if model_id is not None:
        related_mappings.update(db.scalars(select(SiteModelProvider.id).where(SiteModelProvider.model_id == model_id)
                                           .execution_options(include_deleted=True)))

    resources, libraries = defaultdict(set), defaultdict(set)

    def add(code, identity, *, state=None, active=(), invalid=False, library=None, account=None):
        if invalid or (active and state not in active):
            identity = (code, identity)
            code = "unresolved_dependency"
        resources[code].add(identity)
        if viewer_id is not None and account == viewer_id and library is not None:
            libraries[code].add(str(library))

    for identifier, status in db.execute(select(ThinkingTest.request_id, ThinkingTest.status).where(
            ThinkingTest.provider_id == mapping_id, _not_finished(ThinkingTest.status, FINISHED_THINKING_TESTS))):
        add("thinking_test", identifier, state=status, active=("running",))

    finished = aliased(SiteAuditEvent)
    probe_window = datetime.now(timezone.utc) - PROBE_RECOVERY_WINDOW
    for identifier in db.scalars(select(SiteAuditEvent.target_id).where(
            SiteAuditEvent.target_type == "model_probe", SiteAuditEvent.action == "models.probe_started",
            SiteAuditEvent.details["resource_id"].as_string() == str(mapping_id),
            SiteAuditEvent.created_at >= probe_window,
            ~select(finished.id).where(finished.target_type == "model_probe", finished.action == "models.probe_finished",
                finished.target_id == SiteAuditEvent.target_id).exists()).distinct()):
        add("paid_probe", identifier)

    # 先检查任务，再检查发布后的索引，避免 READ COMMITTED 下跨两个查询漏掉原子切换。
    job_state = cast(IngestionJob.state, String)
    def matching_space(column):
        matches = column["mapping_id"].as_string() == str(mapping_id)
        return or_(matches, column["model_id"].as_string() == str(model_id)) if model_id else matches

    for identifier, status, space, library, account in db.execute(select(
            IngestionJob.id, job_state, IngestionJob.embedding_target, KnowledgeBase.id, KnowledgeBase.account_id)
            .select_from(IngestionJob).join(Document).join(KnowledgeBase).where(
                _not_finished(job_state, ("FAILED", "CANCELLED", "SUCCEEDED")),
                matching_space(IngestionJob.embedding_target))):
        info = _dict(space)
        bound = _uuid(info.get("mapping_id"))
        invalid = bound is None and info.get("type") != "legacy" and (
            model_id is not None and _uuid(info.get("model_id")) == model_id)
        if bound == mapping_id or invalid:
            add("ingestion_job", identifier, state=status, active=("QUEUED", "RUNNING"), invalid=invalid,
                library=library, account=account)

    doc_status = cast(Document.status, String)
    for identifier, status, space, library, account in db.execute(select(
            Document.id, doc_status, Document.embedding_space, KnowledgeBase.id, KnowledgeBase.account_id)
            .select_from(Document).join(KnowledgeBase).where(Document.is_active.is_(True),
                _not_finished(doc_status, ("DELETED", "FAILED", "PROCESSING", "QUEUED")),
                matching_space(Document.embedding_space))):
        info = _dict(space)
        bound = _uuid(info.get("mapping_id"))
        invalid = bound is None and info.get("type") != "legacy" and (
            model_id is not None and _uuid(info.get("model_id")) == model_id)
        if bound == mapping_id or invalid:
            add("active_embedding_index", identifier, state=status, active=("READY",), invalid=invalid,
                library=library, account=account)

    for identifier, status in db.execute(select(VideoTask.id, VideoTask.status).where(
            VideoTask.mapping_id == mapping_id, VideoTask.status.not_in(("completed", "failed", "cancelled")))):
        add("video_task", identifier, state=status, active=("queued", "submitting", "running", "saving"))
    from app.models import AudioTask
    for identifier, status in db.execute(select(AudioTask.id, AudioTask.status).where(
            AudioTask.status.in_(("queued", "running", "checking", "uncertain", "saving", "save_failed")),
            AudioTask.receipt["binding"]["mapping_id"].as_string() == str(mapping_id))):
        add("billing_snapshot" if status in ("queued", "running", "checking") else "unresolved_dependency", identifier)

    image_query = select(ImageTask.id, ImageTask.model_id, ImageTask.status, ImageTask.snapshot,
                         ImageTask.settled, case((ImageTask.status == "saving", ImageTask.outputs))).where(
                             _not_finished(ImageTask.status, FINISHED_IMAGE_TASKS))
    for identifier, primary, status, snapshot, settled, outputs in db.execute(image_query):
        if image_is_storage_only(status, settled, outputs):
            continue
        context = _dict(snapshot)
        candidates, broken = _candidate_ids(context, "candidates", mapping_objects=True)
        standard = _uuid(context.get("standard_model_id"))
        invalid = (broken or not isinstance(snapshot, dict)) and (
            standard == model_id if standard is not None else primary in related_mappings)
        if mapping_id in {primary, _uuid(context.get("used_mapping_id")), *candidates} or invalid:
            add("image_task", identifier, state=status, active=("queued", "running"), invalid=invalid)

    for identifier, status, context, account in db.execute(select(ConversationTitleTask.conversation_id,
            ConversationTitleTask.status, ConversationTitleTask.cost_reference, Conversation.account_id)
            .select_from(ConversationTitleTask).join(Conversation).where(
                _not_finished(ConversationTitleTask.status, (*FINISHED_TITLES, "queued")))):
        bound = _uuid(_dict(context).get("provider_id"))
        invalid = bound is None and account in accounts
        if bound == mapping_id or invalid:
            add("title_task", identifier, state=status, active=("running",), invalid=invalid)

    if accounts:
        executions = db.scalars(select(ConversationExecution).join(Conversation).where(
            _not_finished(ConversationExecution.status, FINISHED_EXECUTIONS), Conversation.account_id.in_(accounts)))
        for row in executions:
            try:
                _, _, config, _ = unpack(row)
                ids = [item.site_provider_id for item in (config, *config.fallback_configs)]
                if any(value is not None and _uuid(value) is None for value in ids):
                    raise ValueError("invalid mapping identifier")
            except (ValueError, TypeError, KeyError, AttributeError, MCPError):
                # 无法解包时，只阻断这些账户确实持有的映射绑定。
                add("chat_execution", row.request_id, invalid=True)
                continue
            if mapping_id in map(_uuid, ids):
                add("chat_execution", row.request_id, state=row.status, active=("queued", "running"))

    has_image_task = select(ImageTask.id).where(ImageTask.id == BillingSnapshot.request_id,
                                                ImageTask.account_id == BillingSnapshot.account_id).exists()
    snapshot_rows = db.execute(select(BillingSnapshot.account_id, BillingSnapshot.request_id,
        BillingSnapshot.event_key, BillingSnapshot.status, BillingSnapshot.context).where(
            _not_finished(BillingSnapshot.status, FINISHED_SNAPSHOTS), or_(
                BillingSnapshot.event_key.in_(("model", "rerank")),
                (BillingSnapshot.event_key == "image") & ~has_image_task,
                BillingSnapshot.event_key.startswith("model:"), BillingSnapshot.event_key.startswith("embedding:"))))
    roots, attempts = set(), []
    for account, request, key, status, context in snapshot_rows:
        identity = (account, request)
        info = _dict(context)
        prices = _price_mappings(info.get("prices")) | _price_mappings(info.get("model_prices"))
        matched = mapping_id in prices or _uuid(info.get("model_provider_id")) in binding_ids
        same_standard = model_id is not None and (
            _uuid(info.get("model_id")) == model_id or _uuid(info.get("catalog_model_id")) == model_id)
        invalid = not prices and same_standard and key != "model"
        if key == "model":
            roots.add(identity)
        elif key.startswith("model:"):
            # 历史子快照可能一直为 running；只有对应根请求尚未结束才是依赖。
            if matched or invalid:
                attempts.append((identity, status, invalid))
            continue
        elif key == "rerank":
            candidates, broken = _candidate_ids(info, "rerank_candidate_mapping_ids")
            matched = matched or mapping_id in candidates
            invalid = (invalid and not candidates) or (
                broken and bool((prices | candidates) & related_mappings or same_standard))
        elif key == "image":
            # 图片任务的实际状态优先；无任务的在途账务记录才进入异常分类。
            invalid = matched or invalid
        if matched or invalid:
            add("billing_snapshot", identity, state=status, active=("running",), invalid=invalid)
    for identity, status, invalid in attempts:
        if identity in roots:
            add("billing_snapshot", identity, state=status, active=("running",), invalid=invalid)

    if bindings:
        called = select(ModelCallUsage.request_id).where(ModelCallUsage.provider_id.in_(binding_ids))
        for account, request, status, context, was_called in db.execute(select(ModelUsageRequest.account_id,
                ModelUsageRequest.request_id, ModelUsageRequest.status, ModelUsageRequest.billing_context,
                ModelUsageRequest.request_id.in_(called)).where(
                    ModelUsageRequest.account_id.in_(accounts),
                    _not_finished(ModelUsageRequest.status, ("settled", "pending")))):
            info = _dict(context)
            if (was_called or _uuid(info.get("model_provider_id")) in binding_ids
                    or mapping_id in _price_mappings(info.get("model_prices"))):
                add("billing_snapshot", (account, request), state=status, active=("running",))

    return [{"code": code, "count": len(identities),
             **({"library_ids": sorted(libraries[code])} if libraries[code] else {})}
            for code, identities in sorted(resources.items())]
