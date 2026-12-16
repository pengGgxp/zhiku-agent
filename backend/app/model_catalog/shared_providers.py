"""Site connections and request-scoped accounting associations with shared prices."""
from datetime import datetime, timedelta, timezone
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy import func, or_, select, update
from sqlalchemy.orm import aliased

from app.identity.auth import Access, get_access
from app.infra.db import get_db
from app.integrations import mcp_client
from app.model_catalog.providers import _encrypt_api_key, _decrypt_api_key, lock_model_admission, validate_base_url
from app.model_catalog.connections import CHAT_PROTOCOLS, connection_for, lock_connection, router as connection_router
from app.billing.amounts import decimal_string, effective_multiplier
from app.billing.catalog_prices import price_for, rate
from app.billing.model_usage import CAPABILITIES
from app.billing.model_pricing import ModelMultiplier, get_model
from app.billing.pricing import ModelPrice, complete, settings_locked
from app.models import (
    BillingSnapshot,
    CatalogModel,
    Conversation,
    ConversationExecution,
    ConversationTitleTask,
    Document,
    DocumentStatus,
    ImageModelSettings,
    ImageTask,
    IngestionJob,
    JobState,
    LLMProviderConfig,
    ModelBillingSettings,
    ModelCallUsage,
    ModelConnection,
    ModelUsageRequest,
    SiteAuditEvent,
    SiteModelProvider,
    ThinkingTest,
    UsagePolicy,
    UserModelPolicy,
    User,
)
from app.identity.site_auth import site_admin
from app.operations.site_audit import record
from app.model_catalog.thinking import ThinkingConfig, public_capability
from app.model_catalog.capabilities import ChatProtocol, ImageConfig

router = APIRouter(prefix="/site/admin/llm-providers", tags=["site-admin"])
mapping_router = APIRouter(prefix="/site/admin/model-mappings", tags=["site-admin"])
selection_router = APIRouter(tags=["models"])
Capability = Literal["chat", "image_generation", "image_edit", "embedding", "rerank"]
IMAGE_PROTOCOLS = {"openai_images": "openai_images", "openai_responses_images": "responses", "gemini_images": "gemini"}
FINISHED_IMAGE_TASKS = ("completed", "partial", "failed", "cancelled", "uncertain", "save_failed")
FINISHED_THINKING_TESTS = ("completed", "failed", "interrupted")
# 付费探测单次网络超时最多 60 秒，给连接与读取各阶段留出恢复余量。
PROBE_RECOVERY_WINDOW = timedelta(minutes=5)


def provider_writer(request: Request, db=Depends(get_db), actor=Depends(site_admin)):
    try:
        yield actor
    except Exception:
        db.rollback()
        record(db, actor, "models.management_failed", "model_provider",
            request.path_params.get("identifier", "new"), request=request, result="failure")
        db.commit()
        raise


class SiteProviderInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=120)
    model: str = Field(min_length=1, max_length=200)
    connection_id: UUID
    connection_version: int = Field(ge=1, strict=True)
    model_id: UUID | None = None
    enabled: bool = False
    published: bool | None = None
    capabilities: list[Capability] | None = Field(default=None, max_length=5)
    priority: int | None = Field(default=None, strict=True, ge=-100000, le=100000)
    multiplier_override: ModelMultiplier | None = None
    embedding_revision: str | None = Field(default=None, min_length=1, max_length=120)
    embedding_dimension: int | None = Field(default=None, strict=True, ge=1, le=65536)
    supports_images: bool = Field(default=False, strict=True)
    supports_chat: bool = True
    chat_protocol: ChatProtocol | None = None
    image_config: ImageConfig = Field(default_factory=ImageConfig)
    version: int = Field(default=0, ge=0)
    thinking: ThinkingConfig = Field(default_factory=ThinkingConfig)
    context_capacity: int | None = Field(default=None, ge=1024, le=100_000_000, strict=True)
    max_output_tokens: int | None = Field(default=None, ge=1, le=10_000_000, strict=True)

    @model_validator(mode="after")
    def valid_context(self):
        if (self.context_capacity is None) != (self.max_output_tokens is None):
            raise ValueError("请同时配置模型上下文容量和最大输出")
        if self.context_capacity and self.max_output_tokens >= self.context_capacity * 0.95:
            raise ValueError("最大输出必须小于上下文容量减去安全余量")
        return self


class VersionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=1)


class BatchModels(BaseModel):
    model_config = ConfigDict(extra="forbid")
    connection_version: int = Field(ge=1, strict=True)
    models: list[SiteProviderInput] = Field(min_length=1, max_length=50)


def lock_provider(db, identifier, version=None):
    row = db.get(SiteModelProvider, identifier, with_for_update=True, populate_existing=True)
    if row is None or row.deleted_at is not None:
        raise HTTPException(404, "模型供应商不存在")
    if version is not None and row.version != version:
        raise HTTPException(409, "供应商已更新，请重新加载后保存")
    return row


def mapping_capabilities(row):
    catalog_caps = set(row.catalog_model.capabilities or [])
    if not catalog_caps:
        catalog_caps = legacy_capabilities(row.supports_chat, row.image_config or {})
    return sorted(catalog_caps & set(row.capabilities or catalog_caps))


def legacy_capabilities(supports_chat, image_config):
    result = {"chat"} if supports_chat else set()
    if image_config.get("generate"):
        result.add("image_generation")
    if image_config.get("edit"):
        result.add("image_edit")
    return result


def configured_capabilities(row, connection):
    """返回模型与映射都声明、且具有对应协议配置的能力。"""
    values = set(mapping_capabilities(row))
    image = row.image_config or {}
    if not row.supports_chat or row.chat_protocol not in CHAT_PROTOCOLS:
        values.discard("chat")
    for operation, capability in (("generate", "image_generation"), ("edit", "image_edit")):
        if not image.get(operation):
            values.discard(capability)
    if connection.api_protocol not in {"openai_embeddings", "gemini_embeddings", "chat_completions", "gemini", "custom"} or not (
        row.embedding_revision and row.embedding_dimension
    ):
        values.discard("embedding")
    if connection.api_protocol not in {"openai_rerank", "cohere_rerank", "chat_completions", "custom"}:
        values.discard("rerank")
    return values


def mapping_sale_price(row, capability):
    """逐项优先读取尚未确认迁移的售价，与运行时报价顺序一致。"""
    return price_for(row.legacy_prices, capability) or price_for(row.catalog_model.prices, capability)


def mapping_chat_prices(row):
    return {key: mapping_sale_price(row, key) for key in CAPABILITIES}


def mapping_price_configured(row, capability):
    if capability == "chat":
        return complete(mapping_chat_prices(row))
    quote = rate(mapping_sale_price(row, capability))
    return bool(quote and (quote["credits_per_unit"] is not None or quote["specs"]))


def mapping_availability(row, connection):
    if not row.enabled:
        return "model_disabled"
    if connection is not None and not connection.enabled:
        return "connection_disabled"
    if not connection or not connection.encrypted_api_key or not row.model or not connection.base_url:
        return "service_not_ready"
    capabilities = configured_capabilities(row, connection)
    if not capabilities:
        return "capability_unconfigured"
    if any(mapping_price_configured(row, capability) for capability in capabilities):
        return None
    return "pricing_unconfigured"


def read_provider(db, row):
    settings = db.get(ModelBillingSettings, 1)
    connection = connection_for(db, row)
    reason = mapping_availability(row, connection)
    override = row.multiplier_override
    return {"id": str(row.id), "key": row.key, "name": row.name, "model": row.model,
        "model_id": str(row.model_id), "model_name": row.catalog_model.name,
        "connection_id": str(row.connection_id), "connection_name": connection.name if connection else "",
        "connection_version": connection.version if connection else 0,
        "api_protocol": row.chat_protocol,
        "chat_protocol": row.chat_protocol, "supports_chat": row.supports_chat,
        "image_config": {**ImageConfig().model_dump(mode="json"), **(row.image_config or {})},
        "platform": connection.platform if connection else "custom", "enabled": row.enabled,
        "capabilities": row.capabilities, "effective_capabilities": mapping_capabilities(row),
        "priority": row.priority, "published": row.published,
        "embedding_revision": row.embedding_revision, "embedding_dimension": row.embedding_dimension,
        "multiplier_override": None if override is None else decimal_string(override),
        "effective_multiplier": decimal_string(effective_multiplier(connection.default_multiplier, override)) if connection else None,
        "version": row.version,
        "supports_images": row.supports_images,
        "thinking": row.thinking_config or ThinkingConfig().model_dump(),
        "thinking_version": row.thinking_version,
        "context_capacity": row.context_capacity, "max_output_tokens": row.max_output_tokens,
        "is_default": bool(settings and settings.default_provider_id == row.id),
        "configured": any(mapping_price_configured(row, key) for key in mapping_capabilities(row)),
        "available": reason is None, "unavailable_reason": reason,
        "user_count": db.scalar(select(func.count()).select_from(LLMProviderConfig).where(
            LLMProviderConfig.site_provider_id == row.id)),
        "updated_at": row.updated_at.isoformat()}


def apply_provider(db, row, payload):
    new = row.id is None
    relink = not new and payload.model_id is not None and payload.model_id != row.model_id
    if relink:
        require_legacy_price_confirmation(row)
    connection = lock_connection(db, payload.connection_id, payload.connection_version)
    from app.model_runtime.responses import validate_thinking
    from app.model_catalog.thinking import select_thinking
    protocol = payload.chat_protocol or (row.chat_protocol if row.id else None) or (
        connection.api_protocol if connection.api_protocol in CHAT_PROTOCOLS else "chat_completions")
    row.connection_id, row.name, row.model = connection.id, payload.name.strip(), payload.model.strip()
    if not row.name or not row.model:
        raise HTTPException(422, "名称和模型不能为空")
    fields = payload.model_fields_set
    row.context_capacity, row.max_output_tokens = payload.context_capacity, payload.max_output_tokens
    if new or "supports_images" in fields:
        row.supports_images = payload.supports_images
    row.chat_protocol = protocol
    if new or "supports_chat" in fields:
        row.supports_chat = payload.supports_chat
    if new or "image_config" in fields:
        row.image_config = payload.image_config.model_dump(mode="json")
    if db.scalar(select(SiteModelProvider.id).where(SiteModelProvider.connection_id == connection.id,
            SiteModelProvider.model == row.model, SiteModelProvider.id != row.id)):
        raise HTTPException(422, f"该连接已配置模型 {row.model}")
    if payload.model_id is not None:
        row.catalog_model = get_model(db, payload.model_id)
    if "capabilities" in fields:
        row.capabilities = validate_mapping_capabilities(row.catalog_model, payload.capabilities)
    elif row.capabilities:
        validate_mapping_capabilities(row.catalog_model, row.capabilities)
    if row.catalog_model.capabilities and ("capabilities" in fields or (new or relink) and "supports_chat" not in fields):
        row.supports_chat = "chat" in mapping_capabilities(row)
    if row.supports_chat:
        try:
            validate_thinking(protocol, select_thinking(payload.thinking.model_dump(), 0))
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None
    for field in ("multiplier_override", "embedding_revision", "embedding_dimension"):
        if field in fields:
            setattr(row, field, getattr(payload, field))
    if payload.priority is not None:
        row.priority = payload.priority
    if payload.published is not None:
        row.published = payload.published
    row.enabled = payload.enabled
    check_mapping_enable(row, connection)
    thinking = payload.thinking.model_dump()
    if ThinkingConfig.model_validate(row.thinking_config or {}).model_dump() != thinking:
        row.thinking_config = thinking
        row.thinking_version = (row.thinking_version or 0) + 1


def validate_mapping_capabilities(catalog, capabilities):
    selected = set(capabilities or [])
    if len(selected) != len(capabilities or []):
        raise HTTPException(422, "能力列表包含重复项")
    if not selected <= set(catalog.capabilities or []):
        raise HTTPException(422, "映射能力必须是标准模型能力的子集")
    return sorted(selected) or None


def require_legacy_price_confirmation(row):
    if row.legacy_prices:
        raise HTTPException(409, "此映射仍有待确认的旧售价，请先在标准模型中预览并确认统一售价")


def check_mapping_enable(row, connection):
    if not row.enabled:
        return
    reason = mapping_availability(row, connection)
    if reason:
        raise HTTPException(422, {
            "connection_disabled": "请先启用并完善供应商连接",
            "service_not_ready": "请先启用并完善供应商连接",
            "pricing_unconfigured": "启用前请配置至少一项可用能力的价格，免费须明确填写 0",
            "capability_unconfigured": "请至少配置一项可用的模型能力",
        }[reason])


@mapping_router.get("")
@router.get("")
def list_global(db=Depends(get_db), actor=Depends(site_admin)):
    return [read_provider(db, row) for row in db.scalars(select(SiteModelProvider).order_by(SiteModelProvider.created_at))]


@mapping_router.get("/{identifier}")
@router.get("/{identifier}")
def read_global(identifier: UUID, db=Depends(get_db), actor=Depends(site_admin)):
    row = db.get(SiteModelProvider, identifier)
    if row is None or row.deleted_at is not None:
        raise HTTPException(404, "模型配置不存在")
    return read_provider(db, row)


@mapping_router.post("", status_code=201)
@router.post("", status_code=201)
def create_global(payload: SiteProviderInput, db=Depends(get_db), actor=Depends(provider_writer)):
    settings = settings_locked(db)
    row = new_mapping(settings, payload)
    apply_provider(db, row, payload)
    db.add(row)
    db.flush()
    record(db, actor, "models.created", "model_provider", row.id, details={"fields": sorted(payload.model_fields_set - {"api_key"})})
    db.commit()
    return read_provider(db, row)


def new_mapping(settings, payload):
    row = SiteModelProvider(key=f"model-{uuid4().hex}", enabled=False)
    if payload.model_id is None:
        row.catalog_model = CatalogModel(name=payload.name.strip(),
            capabilities=sorted(set(payload.capabilities or legacy_capabilities(payload.supports_chat, payload.image_config.model_dump()))),
            prices={key: dict(value)
            for key, value in settings.template.items() if key in CAPABILITIES}, template_version=settings.version)
    return row


@connection_router.post("/{identifier}/models", status_code=201)
def create_models(identifier: UUID, payload: BatchModels, db=Depends(get_db), actor=Depends(provider_writer)):
    settings = settings_locked(db)
    lock_connection(db, identifier, payload.connection_version)
    names = [item.model.strip() for item in payload.models]
    if len(set(names)) != len(names):
        raise HTTPException(422, "所选模型重复，请检查后保存")
    rows = []
    for item in payload.models:
        if item.connection_id != identifier or item.connection_version != payload.connection_version:
            raise HTTPException(422, "模型与供应商连接不匹配")
        row = new_mapping(settings, item)
        try:
            apply_provider(db, row, item)
        except HTTPException as exc:
            raise HTTPException(exc.status_code, f"{item.model}：{exc.detail}") from None
        db.add(row)
        db.flush()
        rows.append(row)
    record(db, actor, "models.batch_created", "model_connection", identifier, details={"count": len(rows)})
    db.commit()
    return [read_provider(db, row) for row in rows]


@mapping_router.put("/{identifier}")
@router.put("/{identifier}")
def update_global(identifier: UUID, payload: SiteProviderInput, db=Depends(get_db), actor=Depends(provider_writer)):
    settings_locked(db)
    row = lock_provider(db, identifier, payload.version)
    previous_model_id = str(row.model_id)
    apply_provider(db, row, payload)
    row.version += 1
    record(db, actor, "models.updated", "model_provider", row.id,
           details={"fields": sorted(payload.model_fields_set), "previous_model_id": previous_model_id,
                    "model_id": str(row.catalog_model.id)})
    db.commit()
    return read_provider(db, row)


@router.post("/{identifier}/default")
def set_default(identifier: UUID, payload: VersionInput, db=Depends(get_db), actor=Depends(provider_writer)):
    settings = settings_locked(db)
    row = lock_provider(db, identifier, payload.version)
    if unavailable_reason(db, row, None, True):
        raise HTTPException(422, "默认模型必须启用、连接就绪且价格完整")
    settings.default_provider_id = row.id
    row.version += 1
    record(db, actor, "models.default_selected", "model_provider", row.id)
    db.commit()
    return read_provider(db, row)


@mapping_router.delete("/{identifier}", status_code=204)
@router.delete("/{identifier}", status_code=204)
def delete_global(identifier: UUID, payload: VersionInput, db=Depends(get_db), actor=Depends(provider_writer)):
    settings = settings_locked(db)
    row = lock_provider(db, identifier, payload.version)
    require_legacy_price_confirmation(row)
    if settings.default_provider_id == row.id:
        raise HTTPException(409, "此映射是站点固定默认线路，请先更换默认线路")
    if db.scalar(select(ImageModelSettings.id).where(or_(ImageModelSettings.generate_legacy_mapping_id == row.id,
                                                         ImageModelSettings.edit_legacy_mapping_id == row.id)).limit(1)):
        raise HTTPException(409, "旧图片默认设置仍引用此映射，请先调整图片默认模型")
    mapping_id = str(row.id)
    if any(default == mapping_id or mapping_id in (available or []) for default, available in db.execute(
            select(UserModelPolicy.default_model, UserModelPolicy.available_models))):
        raise HTTPException(409, "账户模型策略仍直接引用此映射，请先调整策略")
    bindings = db.scalars(select(LLMProviderConfig).where(LLMProviderConfig.site_provider_id == row.id)
                          .with_for_update()).all()
    if any(binding.active and binding.enabled for binding in bindings):
        raise HTTPException(409, "工作区仍显式绑定此映射，请保留停用状态")
    if _mapping_in_use(db, row.id, bindings):
        raise HTTPException(409, "此映射仍被在途任务或现有向量索引使用，请保留停用状态")
    # 归档保留映射身份和所有历史关系；旧终态任务不再需要用于上游执行的凭据。
    # 清理凭据不属于任务进度变更，不触发 updated_at 的自动更新时间。
    db.execute(update(ImageTask).where(ImageTask.model_id == row.id, ImageTask.status.in_(FINISHED_IMAGE_TASKS),
                                       ImageTask.encrypted_credentials != "").values(
                                           encrypted_credentials="", updated_at=ImageTask.updated_at))
    row.deleted_at = datetime.now(timezone.utc)
    row.enabled = False
    row.version += 1
    record(db, actor, "models.deleted", "model_provider", row.id)
    db.commit()


def _mapping_in_use(db, identifier, bindings):
    """只检查依赖当前映射的在途任务及可检索的受管向量空间。"""
    mapping_id = str(identifier)
    if db.scalar(select(ThinkingTest.request_id).where(ThinkingTest.provider_id == identifier,
            ThinkingTest.status.notin_(FINISHED_THINKING_TESTS)).limit(1)):
        return True
    if db.scalar(select(ImageTask.id).where(ImageTask.model_id == identifier,
            ImageTask.status.notin_(FINISHED_IMAGE_TASKS)).limit(1)):
        return True
    finished_probe = aliased(SiteAuditEvent)
    if db.scalar(select(SiteAuditEvent.id).where(
        SiteAuditEvent.target_type == "model_probe", SiteAuditEvent.action == "models.probe_started",
        SiteAuditEvent.details["resource_id"].as_string() == mapping_id,
        SiteAuditEvent.created_at >= datetime.now(timezone.utc) - PROBE_RECOVERY_WINDOW,
        ~select(finished_probe.id).where(finished_probe.target_type == "model_probe",
            finished_probe.action == "models.probe_finished", finished_probe.target_id == SiteAuditEvent.target_id
        ).exists(),
    ).limit(1)):
        return True
    # 先查任务再查索引，避免并发完成任务并发布新空间时跨两个读快照漏检。
    if db.scalar(select(IngestionJob.id).where(IngestionJob.state.in_((JobState.QUEUED, JobState.RUNNING)),
            IngestionJob.embedding_target["mapping_id"].as_string() == mapping_id).limit(1)):
        return True
    if db.scalar(select(Document.id).where(Document.is_active.is_(True), Document.status == DocumentStatus.READY,
            Document.embedding_space["mapping_id"].as_string() == mapping_id).limit(1)):
        return True
    if db.scalar(select(BillingSnapshot.id).where(BillingSnapshot.status == "running", or_(
            (BillingSnapshot.event_key == "rerank") &
            (BillingSnapshot.context["prices"]["rerank"]["mapping_id"].as_string() == mapping_id),
            BillingSnapshot.event_key.startswith("embedding:") &
            (BillingSnapshot.context["prices"]["embedding"]["mapping_id"].as_string() == mapping_id))).limit(1)):
        return True
    for context in db.scalars(select(BillingSnapshot.context).where(BillingSnapshot.status == "running",
                                                                    BillingSnapshot.event_key == "rerank")):
        if mapping_id in context.get("rerank_candidate_mapping_ids", ()):
            return True
    if db.scalar(select(ConversationTitleTask.conversation_id).where(ConversationTitleTask.status == "running",
            ConversationTitleTask.cost_reference["provider_id"].as_string() == mapping_id).limit(1)):
        return True
    # 图片主线路有外键，其他在途候选记录在冻结快照中。
    for snapshot in db.scalars(select(ImageTask.snapshot).where(ImageTask.status.notin_(FINISHED_IMAGE_TASKS))):
        if any(candidate.get("mapping_id") == mapping_id for candidate in snapshot.get("candidates", [])):
            return True
    if not bindings:
        return False
    binding_ids = [binding.id for binding in bindings]
    identifiers = [str(identifier) for identifier in binding_ids]
    legacy_roots = select(BillingSnapshot.request_id).where(BillingSnapshot.status == "running",
                                                            BillingSnapshot.event_key == "model")
    if db.scalar(select(BillingSnapshot.id).where(or_(
            (BillingSnapshot.event_key == "model") & (BillingSnapshot.status == "running") &
            BillingSnapshot.context["model_provider_id"].as_string().in_(identifiers),
            BillingSnapshot.event_key.startswith("model:") & BillingSnapshot.request_id.in_(legacy_roots) &
            (BillingSnapshot.context["prices"]["llm_input_tokens"]["mapping_id"].as_string() == mapping_id))).limit(1)):
        return True
    if db.scalar(select(ModelUsageRequest.request_id).where(ModelUsageRequest.status == "running", or_(
            ModelUsageRequest.billing_context["model_provider_id"].as_string().in_(identifiers),
            ModelUsageRequest.request_id.in_(select(ModelCallUsage.request_id).where(
                ModelCallUsage.provider_id.in_(binding_ids))))).limit(1)):
        return True
    # 对话候选保存在加密任务中：只检查有此绑定的账户的在途任务。
    from app.conversations.jobs import unpack

    executions = db.scalars(select(ConversationExecution).join(Conversation).where(
        ConversationExecution.status.in_(("queued", "running")),
        Conversation.account_id.in_({binding.account_id for binding in bindings})))
    for execution in executions:
        try:
            _, _, config, _ = unpack(execution)
        except (ValueError, TypeError, KeyError, mcp_client.MCPError):
            # 无法确认冻结线路时，不归档可能仍在使用的映射。
            return True
        if any(item.site_provider_id == mapping_id for item in (config, *config.fallback_configs)):
            return True
    return False


def unavailable_reason(db, provider, binding, shared):
    if not provider.supports_chat or "chat" not in mapping_capabilities(provider):
        return "not_chat_model"
    if not provider.enabled:
        return "model_disabled"
    connection = connection_for(db, provider, refresh=True)
    if connection is not None and not connection.enabled:
        return "connection_disabled"
    if not connection or not connection.encrypted_api_key or not provider.model or not connection.base_url:
        return "service_not_ready"
    if shared:
        prices = mapping_chat_prices(provider)
    elif binding is None:
        return "service_not_ready"
    else:
        prices = {p.capability: {key: getattr(p, key) for key in (
            "capability", "unit", "unit_size", "credits_per_unit", "enabled")}
            for p in db.scalars(select(UsagePolicy).where(
                UsagePolicy.provider_id == binding.id, UsagePolicy.capability.in_(CAPABILITIES)))}
    return None if complete(prices) else "pricing_unconfigured"


def visible_providers(db, account_id):
    # Management previews retain disabled entries. User selection applies account policy.
    return db.scalars(select(SiteModelProvider).order_by(SiteModelProvider.created_at)).all()


def choices(db, account_id):
    providers = []
    for row in visible_providers(db, account_id):
        reason = unavailable_reason(db, row, None, True)
        providers.append({"id": str(row.id), "name": row.name, "model": row.model,
            "supports_images": row.supports_images,
            "supports_tools": ThinkingConfig.model_validate(row.thinking_config or {}).supports_tools,
            "thinking": public_capability(row.thinking_config, row.thinking_version),
            "context_capacity": row.context_capacity, "max_output_tokens": row.max_output_tokens,
            "available": reason is None, "unavailable_reason": reason, "enabled": row.enabled})
    return providers


@selection_router.get("/models")
def model_directory(db=Depends(get_db), access: Access = Depends(get_access)):
    from app.model_catalog.routing import public_models

    data = public_models(db, access.user_id)
    return {**data, "items": data["models"]}


@selection_router.get("/models/available")
def available_models(db=Depends(get_db), access: Access = Depends(get_access)):
    data = model_directory(db, access)
    return {**data, "default_provider_id": data["default_model_id"],
        "providers": [item for item in data["models"] if "chat" in item["capabilities"]]}


def request_binding(db, account_id, identifier):
    lock_model_admission(db)
    db.get(User, account_id, with_for_update=True, populate_existing=True)
    row = lock_provider(db, identifier)
    policy = db.get(UserModelPolicy, account_id, populate_existing=True)
    if policy is not None and str(row.id) not in {str(item) for item in policy.available_models or []}:
        raise HTTPException(403, "当前账号未开通此模型")
    binding = db.scalar(select(LLMProviderConfig).where(
        LLMProviderConfig.account_id == account_id,
        LLMProviderConfig.site_provider_id == identifier))
    reason = unavailable_reason(db, row, binding, True)
    if reason:
        messages = {"not_chat_model": "此模型不支持对话，请选择其他模型",
            "model_disabled": "模型已停用，请选择其他模型",
            "connection_disabled": "模型服务已停用，请选择其他模型",
            "pricing_unconfigured": "模型价格尚未配置完整，请联系站点管理员",
            "service_not_ready": "模型服务尚未就绪，请联系站点管理员"}
        raise HTTPException(409, messages[reason])
    if binding is None:
        binding = LLMProviderConfig(account_id=account_id, site_provider_id=row.id,
            key=f"shared-{row.id}", name=row.name, base_url="", model=row.model,
            encrypted_api_key="", enabled=True, active=False)
        db.add(binding)
        db.flush()
    return binding, row


def assert_available(identifier, connection_id=None):
    from app.infra.db import SessionLocal
    from app.model_runtime.client import LLMConfigurationError
    with SessionLocal() as db:
        row = db.get(SiteModelProvider, UUID(identifier))
        connection = (db.get(ModelConnection, UUID(connection_id)) if connection_id
            else connection_for(db, row) if row else None)
        if row is None or not row.enabled or not connection or not connection.enabled:
            raise LLMConfigurationError("当前模型已停用，请选择其他模型")


def migrate_connections(db, settings):
    """Console only: preserve old associations/prices and never print credentials."""
    from app.models import Conversation, ModelUsageRequest
    if db.scalar(select(Conversation.id).where(Conversation.active_request_id.is_not(None)).limit(1)) or db.scalar(
        select(ModelUsageRequest.request_id).where(ModelUsageRequest.status == "running").limit(1)):
        raise ValueError("Drain active model requests before migrating connections.")
    migration = settings_locked(db)
    if migration.connections_migrated:
        return 0
    count = 0
    for binding in db.scalars(select(LLMProviderConfig).where(
            LLMProviderConfig.site_provider_id.is_(None), LLMProviderConfig.encrypted_api_key != "")):
        _decrypt_api_key(binding.encrypted_api_key)
        prices = {p.capability: {key: getattr(p, key) for key in ("capability", "unit", "unit_size", "credits_per_unit", "enabled")}
            for p in db.scalars(select(UsagePolicy).where(UsagePolicy.provider_id == binding.id, UsagePolicy.capability.in_(CAPABILITIES)))}
        prices = {key: ModelPrice.model_validate(value).model_dump() for key, value in prices.items()}
        connection = ModelConnection(name=binding.name, platform="custom", base_url=binding.base_url,
            encrypted_api_key=binding.encrypted_api_key, timeout_seconds=binding.timeout_seconds, enabled=True)
        db.add(connection)
        db.flush()
        row = SiteModelProvider(key=f"legacy-{binding.id}", name=binding.name, connection_id=connection.id,
            model=binding.model,
            enabled=binding.enabled, published=False,
            catalog_model=CatalogModel(name=binding.name, capabilities=["chat"], prices=prices))
        db.add(row)
        db.flush()
        binding.site_provider_id, binding.encrypted_api_key, binding.base_url = row.id, "", ""
        count += 1
    targets = [w for w in db.scalars(select(User).where(User.is_suspended.is_(False))) if not db.scalar(select(LLMProviderConfig.id).where(
        LLMProviderConfig.account_id == w.id, LLMProviderConfig.active.is_(True)))]
    if targets:
        if not settings.llm_configured:
            raise ValueError("Legacy environment model is incomplete; migration aborted.")
        row = db.scalar(select(SiteModelProvider).where(SiteModelProvider.key == "legacy-environment"))
        if row is None:
            connection = ModelConnection(name="平台模型", platform="custom", base_url=validate_base_url(settings.llm_base_url),
                encrypted_api_key=_encrypt_api_key(settings.llm_api_key.get_secret_value()),
                timeout_seconds=settings.llm_timeout_seconds, enabled=True)
            db.add(connection)
            db.flush()
            row = SiteModelProvider(key="legacy-environment", name="平台模型", connection_id=connection.id,
                model=settings.llm_model, enabled=True, published=True,
                catalog_model=CatalogModel(name="平台模型", capabilities=["chat"]))
            db.add(row)
            db.flush()
        for workspace in targets:
            binding = LLMProviderConfig(account_id=workspace.id, site_provider_id=row.id, key="legacy-environment",
                name=row.name, model=row.model, base_url="", encrypted_api_key="", active=True, enabled=True)
            db.add(binding)
            db.flush()
            for policy in db.scalars(select(UsagePolicy).where(UsagePolicy.account_id == workspace.id,
                UsagePolicy.provider_id.is_(None), UsagePolicy.capability.in_(CAPABILITIES))):
                policy.provider_id = binding.id
            count += 1
    db.flush()
    for binding in db.scalars(select(LLMProviderConfig).where(LLMProviderConfig.active.is_(True))):
        row = db.get(SiteModelProvider, binding.site_provider_id)
        connection = connection_for(db, row) if row else None
        if not row or not row.enabled or not connection or not _decrypt_api_key(connection.encrypted_api_key):
            raise ValueError("An active workspace connection is unavailable; migration aborted.")
    migration.connections_migrated = True
    record(db, None, "models.migrated", "model_provider", "migration", details={"associations": count})
    return count
