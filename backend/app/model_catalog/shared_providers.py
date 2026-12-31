"""Site connections and request-scoped accounting associations with shared prices."""
from datetime import datetime, timezone
from hmac import compare_digest
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import func, or_, select, update

from app.identity.auth import Access, get_access
from app.infra.db import get_db
from app.model_catalog.providers import lock_model_admission
from app.model_catalog.connections import CHAT_PROTOCOLS, connection_for, lock_connection, router as connection_router
from app.model_catalog.parameters import TechnicalParameters
from app.model_catalog.removal import load_removal_impact
from app.model_catalog.removal_blockers import FINISHED_IMAGE_TASKS, image_is_storage_only, mapping_removal_blockers
from app.billing.amounts import decimal_string, effective_multiplier
from app.billing.catalog_prices import CHAT, rate, sale_basis
from app.billing.model_usage import CAPABILITIES
from app.billing.model_pricing import ModelMultiplier, get_model
from app.billing.pricing import complete, settings_locked
from app.models import (
    CatalogModel,
    ImageTask,
    LLMProviderConfig,
    ModelBillingSettings,
    ModelConnection,
    SiteModelProvider,
    UsagePolicy,
    User,
)
from app.identity.site_auth import site_admin
from app.operations.site_audit import record
from app.model_catalog.thinking import ThinkingConfig
from app.model_catalog.capabilities import ChatProtocol, ImageConfig, effective_image_config

from app.model_catalog.audio import AUDIO, AudioProtocol, Capability
from app.model_catalog.video import ADAPTERS, adapter_for, specifications

router = APIRouter(prefix="/site/admin/llm-providers", tags=["site-admin"])
mapping_router = APIRouter(prefix="/site/admin/model-mappings", tags=["site-admin"])
selection_router = APIRouter(tags=["models"])
IMAGE_PROTOCOLS = {"openai_images": "openai_images", "openai_responses_images": "responses", "gemini_images": "gemini"}


def provider_writer(request: Request, db=Depends(get_db), actor=Depends(site_admin)):
    try:
        yield actor
    except Exception:
        db.rollback()
        record(db, actor, "models.management_failed", "model_provider",
            request.path_params.get("identifier", "new"), request=request, result="failure")
        db.commit()
        raise


class MappingParameters(TechnicalParameters):
    video_protocol: str | None = None
    audio: AudioProtocol | None = None

    @field_validator("video_protocol")
    @classmethod
    def known_adapter(cls, value):
        if value not in (None, "auto") and value not in ADAPTERS:
            raise ValueError("未知视频模型适配器")
        return value


class SiteProviderInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=120)
    model: str = Field(min_length=1, max_length=200)
    connection_id: UUID
    connection_version: int = Field(ge=1, strict=True)
    model_id: UUID | None = None
    enabled: bool = False
    published: bool | None = None
    capabilities: list[Capability] | None = Field(default=None, max_length=7 + len(AUDIO))
    priority: int | None = Field(default=None, strict=True, ge=-100000, le=100000)
    multiplier_override: ModelMultiplier | None = None
    embedding_protocol: Literal["openai_embeddings", "gemini_embeddings", "bailian_embeddings"] | None = None
    rerank_protocol: Literal["openai_rerank", "cohere_rerank", "bailian_rerank"] | None = None
    embedding_revision: str | None = Field(default=None, min_length=1, max_length=120)
    embedding_dimension: int | None = Field(default=None, strict=True, ge=1, le=65536)
    supports_images: bool = Field(default=False, strict=True)
    supports_chat: bool = True
    chat_protocol: ChatProtocol | None = None
    image_config: ImageConfig | None = None
    version: int = Field(default=0, ge=0)
    thinking: ThinkingConfig | None = None
    context_capacity: int | None = Field(default=None, ge=1024, le=100_000_000, strict=True)
    max_output_tokens: int | None = Field(default=None, ge=1, le=10_000_000, strict=True)
    technical_parameters: MappingParameters | None = None

class VersionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=1)


class RemovalInput(VersionInput):
    preview_token: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")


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


def effective_protocol(row, connection, capability):
    """检索协议按能力覆盖；旧线路继续读取当前连接。"""
    if capability in ("video_generation", "video_edit"):
        return ADAPTERS[adapter_for(row, connection)].protocol
    if capability in AUDIO:
        return ((row.technical_parameters or {}).get("audio") or {}).get("protocol")
    if capability == "chat":
        return row.chat_protocol
    if capability in ("embedding", "rerank"):
        override = getattr(row, f"{capability}_protocol", None)
        if override:
            return override
    return connection.api_protocol if connection else None


def configuration_error(row, connection, capability):
    if capability not in mapping_capabilities(row):
        return "请先为标准模型和线路选择对应能力"
    protocol = effective_protocol(row, connection, capability)
    if capability == "video_edit" and not ADAPTERS[adapter_for(row, connection)].edit:
        return "此视频适配器不支持视频编辑，请取消该线路的视频编辑能力"
    if capability == "video_generation" and not specifications(row.catalog_model, adapter_for(row, connection)):
        return "标准模型与视频线路没有共同规格，请检查时长、分辨率和画幅"
    if capability in AUDIO and protocol not in {"bailian_audio", "volcengine_audio", "siliconflow_audio"}:
        return "请选择音频原生协议"
    if capability == "embedding":
        if protocol not in {"openai_embeddings", "gemini_embeddings", "bailian_embeddings", "chat_completions", "gemini", "custom"}:
            return "当前协议不支持向量化，请在线路中选择向量协议"
        if not (row.embedding_revision or "").strip() or not row.embedding_dimension:
            return "请填写向量空间版本和向量维度"
    if capability == "rerank" and protocol not in {"openai_rerank", "cohere_rerank", "bailian_rerank", "chat_completions", "custom"}:
        return "当前协议不支持重排，请在线路中选择重排协议"
    return None


def configured_capabilities(row, connection):
    """返回模型与映射都声明、且具有对应协议配置的能力。"""
    from app.model_catalog.runtime_parameters import accepts_text, effective_chat_parameters

    values = set(mapping_capabilities(row))
    image = effective_image_config(row)
    params = effective_chat_parameters(row)
    if not row.supports_chat or row.chat_protocol not in CHAT_PROTOCOLS or not accepts_text(params):
        values.discard("chat")
    for operation, capability in (("generate", "image_generation"), ("edit", "image_edit")):
        if not image.get(operation):
            values.discard(capability)
    for capability in values & {"embedding", "rerank", "video_generation", "video_edit", *AUDIO}:
        if configuration_error(row, connection, capability):
            values.discard(capability)
    return values


def mapping_sale_price(row, capability):
    """逐项优先读取尚未确认迁移的售价，与运行时报价顺序一致。"""
    return sale_basis(row.catalog_model.prices, row.legacy_prices, capability)[0]


def mapping_chat_prices(row):
    return {key: mapping_sale_price(row, key) for key in CHAT}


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
    if not connection or connection.deleted_at is not None or not connection.encrypted_api_key or not row.model or not connection.base_url:
        return "service_not_ready"
    capabilities = configured_capabilities(row, connection)
    if not capabilities:
        return "capability_unconfigured"
    if any(mapping_price_configured(row, capability) for capability in capabilities):
        return None
    return "pricing_unconfigured"


def read_provider(db, row):
    from app.model_catalog.runtime_parameters import effective_chat_parameters, effective_parameters
    from app.model_catalog.thinking import resolve_thinking

    settings = db.get(ModelBillingSettings, 1)
    connection = connection_for(db, row)
    reason = mapping_availability(row, connection)
    override = row.multiplier_override
    has_chat = "chat" in mapping_capabilities(row) and row.supports_chat
    params = effective_chat_parameters(row) if has_chat else effective_parameters(row)
    thinking = resolve_thinking(row, parameters=params)
    automatic = resolve_thinking(row, parameters=params, raw=None)
    image = effective_image_config(row)
    return {"id": str(row.id), "key": row.key, "name": row.name, "model": row.model,
        "model_id": str(row.model_id), "model_name": row.catalog_model.name, "model_key": row.catalog_model.model_key,
        "connection_id": str(row.connection_id), "connection_name": connection.name if connection else "",
        "connection_version": connection.version if connection else 0,
        "api_protocol": row.chat_protocol,
        "embedding_protocol": row.embedding_protocol, "rerank_protocol": row.rerank_protocol,
        "effective_embedding_protocol": effective_protocol(row, connection, "embedding"),
        "effective_rerank_protocol": effective_protocol(row, connection, "rerank"),
        "chat_protocol": row.chat_protocol, "supports_chat": row.supports_chat,
        "image_config": {**ImageConfig().model_dump(mode="json"), **(row.image_config or {})},
        "image_operations": [op for op in ("generate", "edit") if image.get(op)],
        "inherits_image": not bool(row.image_config),
        "platform": connection.platform if connection else "custom", "enabled": row.enabled,
        "capabilities": row.capabilities, "effective_capabilities": mapping_capabilities(row),
        "priority": row.priority, "published": row.published,
        "embedding_revision": row.embedding_revision, "embedding_dimension": row.embedding_dimension,
        "multiplier_override": None if override is None else decimal_string(override),
        "effective_multiplier": decimal_string(effective_multiplier(connection.default_multiplier, override)) if connection else None,
        "version": row.version,
        # 非对话线路在管理接口中保留旧字段，不据此公开对话输入能力。
        "supports_images": "image" in params["input_modalities"] if has_chat else row.supports_images,
        "legacy_supports_images": row.supports_images,
        "thinking": row.thinking_config or ThinkingConfig().model_dump(),
        "thinking_version": row.thinking_version,
        "thinking_source": thinking.source,
        "effective_thinking": thinking.config.model_dump(), "effective_thinking_version": thinking.version,
        "automatic_thinking": automatic.config.model_dump(), "automatic_thinking_source": automatic.source,
        "context_capacity": row.context_capacity, "max_output_tokens": row.max_output_tokens,
        "technical_parameters": row.technical_parameters or {},
        "effective_technical_parameters": params,
        "is_default": bool(settings and settings.default_provider_id == row.id),
        "configured": any(mapping_price_configured(row, key) for key in mapping_capabilities(row)),
        "available": reason is None, "unavailable_reason": reason,
        "user_count": db.scalar(select(func.count()).select_from(LLMProviderConfig).where(
            LLMProviderConfig.site_provider_id == row.id)),
        "updated_at": row.updated_at.isoformat()}


def apply_provider(db, row, payload):
    new = row.id is None
    name, alias = payload.name.strip(), payload.model.strip()
    if not name or not alias:
        raise HTTPException(422, "名称和模型不能为空")
    if not new and (payload.connection_id != row.connection_id or alias != row.model
                    or payload.model_id not in (None, row.model_id)):
        raise HTTPException(409, "已绑定线路的标准模型、连接和上游模型 ID 不可更换")
    if row.catalog_model.retired_at is not None:
        raise HTTPException(404, "未找到该标准模型")
    connection = lock_connection(db, payload.connection_id, payload.connection_version)
    protocol = payload.chat_protocol or (row.chat_protocol if row.id else None) or (
        connection.api_protocol if connection.api_protocol in CHAT_PROTOCOLS else "chat_completions")
    row.name = name
    fields = payload.model_fields_set
    apply_mapping_limits(row, payload)
    if new or "supports_images" in fields:
        row.supports_images = payload.supports_images
    row.chat_protocol = protocol
    if new or "supports_chat" in fields:
        row.supports_chat = payload.supports_chat
    if new or "image_config" in fields:
        row.image_config = payload.image_config.model_dump(mode="json") if payload.image_config else {}
    if "capabilities" in fields:
        row.capabilities = validate_mapping_capabilities(row.catalog_model, payload.capabilities)
    elif row.capabilities:
        validate_mapping_capabilities(row.catalog_model, row.capabilities)
    if row.catalog_model.capabilities and ("capabilities" in fields or new and "supports_chat" not in fields):
        row.supports_chat = "chat" in mapping_capabilities(row)
    for field in ("multiplier_override", "embedding_revision", "embedding_dimension", "embedding_protocol", "rerank_protocol"):
        if field in fields:
            setattr(row, field, getattr(payload, field))
    if payload.priority is not None:
        row.priority = payload.priority
    if payload.published is not None:
        row.published = payload.published
    row.enabled = payload.enabled
    thinking_changed = False
    if "thinking" in fields:
        thinking = (payload.thinking or ThinkingConfig()).model_dump()
        if ThinkingConfig.model_validate(row.thinking_config or {}).model_dump() != thinking:
            row.thinking_config = {} if thinking == ThinkingConfig().model_dump() else thinking
            row.thinking_version = (row.thinking_version or 0) + 1
            thinking_changed = True
    validate_mapping_limits(row, validate_override=thinking_changed)
    check_mapping_enable(row, connection)


def apply_mapping_limits(row, payload):
    fields = payload.model_fields_set
    if "technical_parameters" in fields:
        parameters = payload.technical_parameters
        row.technical_parameters = parameters.model_dump(exclude_none=True) if parameters is not None else {}
        # 新字段是首选；切回继承时不能意外恢复旧数值限制。
        row.context_capacity = row.max_output_tokens = None
    else:
        for field in ("context_capacity", "max_output_tokens"):
            if field in fields:
                setattr(row, field, getattr(payload, field))


def validate_mapping_limits(row, *, validate_override=False):
    from app.model_catalog.thinking import resolve_thinking
    from app.model_runtime.responses import validate_thinking

    if row.supports_chat:
        try:
            policy = resolve_thinking(row, validate_override=validate_override)
            validate_thinking(row.chat_protocol, policy.select())
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None


def validate_mapping_capabilities(catalog, capabilities):
    selected = set(capabilities or [])
    if len(selected) != len(capabilities or []):
        raise HTTPException(422, "能力列表包含重复项")
    if not selected <= set(catalog.capabilities or []):
        raise HTTPException(422, "映射能力必须是标准模型能力的子集")
    return sorted(selected) or None


def check_mapping_enable(row, connection):
    if not row.enabled:
        return
    reason = mapping_availability(row, connection)
    if reason == "capability_unconfigured":
        for capability in mapping_capabilities(row):
            if error := configuration_error(row, connection, capability):
                raise HTTPException(422, error)
    if reason:
        raise HTTPException(422, {
            "connection_disabled": "请先启用并完善供应商连接",
            "service_not_ready": "请先启用并完善供应商连接",
            "pricing_unconfigured": "启用前请配置至少一项可用能力的价格，免费须明确填写 0",
            "capability_unconfigured": "请先为标准模型和线路选择能力，并完善对应的对话或图片配置",
        }[reason])


@mapping_router.get("")
@router.get("")
def list_global(db=Depends(get_db), actor=Depends(site_admin)):
    return [read_provider(db, row) for row in db.scalars(select(SiteModelProvider).join(CatalogModel).where(
        SiteModelProvider.deleted_at.is_(None), CatalogModel.retired_at.is_(None)).order_by(SiteModelProvider.created_at))]


@mapping_router.get("/{identifier}")
@router.get("/{identifier}")
def read_global(identifier: UUID, db=Depends(get_db), actor=Depends(site_admin)):
    row = db.get(SiteModelProvider, identifier)
    if row is None or row.deleted_at is not None or row.catalog_model.retired_at is not None:
        raise HTTPException(404, "模型配置不存在")
    return read_provider(db, row)


@mapping_router.post("", status_code=201)
@router.post("", status_code=201)
def create_global(payload: SiteProviderInput, db=Depends(get_db), actor=Depends(provider_writer)):
    settings_locked(db)
    connection = lock_connection(db, payload.connection_id, payload.connection_version)
    row, new = new_mapping(db, connection, payload.model, payload.model_id)
    if not new:
        return read_provider(db, row)
    apply_provider(db, row, payload)
    db.add(row)
    db.flush()
    record(db, actor, "models.created", "model_provider", row.id, details={"fields": sorted(payload.model_fields_set - {"api_key"})})
    db.commit()
    return read_provider(db, row)


def new_mapping(db, connection, alias, model_id):
    """在持有设置及连接写锁时检查连接内身份并构造映射。"""
    alias = alias.strip()
    if not alias:
        raise HTTPException(422, "请填写上游模型 ID")
    if model_id is None:
        raise HTTPException(422, "请先在标准模型目录添加并选择标准模型")
    catalog = get_model(db, model_id)
    if catalog.retired_at is not None:
        raise HTTPException(404, "未找到该标准模型")
    active = None
    for row in db.scalars(select(SiteModelProvider).join(CatalogModel).where(
        SiteModelProvider.connection_id == connection.id, SiteModelProvider.model == alias,
        CatalogModel.retired_at.is_(None)).execution_options(include_deleted=True)):
        if row.model_id != catalog.id:
            raise HTTPException(409, "此上游模型 ID 已绑定到其他标准模型，不可更换")
        if row.deleted_at is None:
            active = row
    if active is not None:
        return active, False
    return SiteModelProvider(key=f"model-{uuid4().hex}", enabled=False, connection_id=connection.id,
                             model=alias, catalog_model=catalog), True


@connection_router.post("/{identifier}/models", status_code=201)
def create_models(identifier: UUID, payload: BatchModels, db=Depends(get_db), actor=Depends(provider_writer)):
    settings_locked(db)
    connection = lock_connection(db, identifier, payload.connection_version)
    names = [item.model.strip() for item in payload.models]
    if len(set(names)) != len(names):
        raise HTTPException(422, "所选模型重复，请检查后保存")
    rows = []
    for item in payload.models:
        if item.connection_id != identifier or item.connection_version != payload.connection_version:
            raise HTTPException(422, "模型与供应商连接不匹配")
        try:
            row, new = new_mapping(db, connection, item.model, item.model_id)
            if new:
                apply_provider(db, row, item)
                db.add(row)
                db.flush()
        except HTTPException as exc:
            raise HTTPException(exc.status_code, f"{item.model}：{exc.detail}") from None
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
    if unavailable_reason(db, row, None, True, platform=True):
        raise HTTPException(422, "默认模型必须启用、连接就绪且价格完整")
    settings.default_provider_id = row.id
    row.version += 1
    record(db, actor, "models.default_selected", "model_provider", row.id)
    db.commit()
    return read_provider(db, row)


def _removal_state(db, identifier, version, actor):
    settings = settings_locked(db)
    row = lock_provider(db, identifier, version)
    impact = load_removal_impact(db, settings, row)
    return impact, mapping_removal_blockers(db, row.id, viewer_id=actor.id if actor is not None else None)


@mapping_router.post("/{identifier}/removal-preview")
@router.post("/{identifier}/removal-preview")
def removal_preview(identifier: UUID, payload: VersionInput, db=Depends(get_db), actor=Depends(site_admin)):
    impact, blockers = _removal_state(db, identifier, payload.version, actor)
    result = {"version": impact.mapping.version, "preview_token": None if blockers else impact.token(actor.id),
              **impact.details, "blockers": blockers}
    db.rollback()
    return result


@mapping_router.delete("/{identifier}", status_code=204)
@router.delete("/{identifier}", status_code=204)
def delete_global(identifier: UUID, payload: RemovalInput, db=Depends(get_db), actor=Depends(provider_writer)):
    impact, blockers = _removal_state(db, identifier, payload.version, actor)
    if blockers:
        raise HTTPException(409, "此映射仍被在途任务或现有向量索引使用，请保留停用状态")
    details = impact.details
    token = getattr(payload, "preview_token", None)
    if token is not None:
        if not compare_digest(token, impact.token(actor.id)):
            raise HTTPException(409, "移除影响已变化，请重新预览后确认")
    elif details["impacts"]:
        raise HTTPException(409, "请先预览并确认移除影响")
    impact.clear()
    row = impact.mapping
    # 归档保留映射身份和所有历史关系；旧终态任务不再需要用于上游执行的凭据。
    # 清理凭据不属于任务进度变更，不触发 updated_at 的自动更新时间。
    saving = [identifier for identifier, outputs in db.execute(select(ImageTask.id, ImageTask.outputs).where(
        ImageTask.model_id == row.id, ImageTask.status == "saving", ImageTask.settled.is_(True),
        ImageTask.encrypted_credentials != "")) if image_is_storage_only("saving", True, outputs)]
    db.execute(update(ImageTask).where(ImageTask.model_id == row.id,
                                       or_(ImageTask.status.in_(FINISHED_IMAGE_TASKS),
                                           (ImageTask.status == "saving") & ImageTask.id.in_(saving)),
                                       ImageTask.encrypted_credentials != "").values(
                                           encrypted_credentials="", updated_at=ImageTask.updated_at))
    row.deleted_at = datetime.now(timezone.utc)
    row.enabled = False
    row.version += 1
    record(db, actor, "models.deleted", "model_provider", row.id, details={
        "count": details["affected_accounts"], "fields": {item["code"]: item["count"] for item in details["impacts"]},
    })
    db.commit()


def unavailable_reason(db, provider, binding, shared, *, platform=False):
    from app.model_catalog.runtime_parameters import accepts_text, effective_chat_parameters

    params = effective_chat_parameters(provider)
    if (provider.catalog_model.retired_at is not None or not provider.supports_chat
            or "chat" not in mapping_capabilities(provider) or not accepts_text(params)):
        return "not_chat_model"
    if not provider.enabled:
        return "model_disabled"
    if not platform and not provider.published:
        return "model_unpublished"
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
    from app.model_catalog.runtime_parameters import effective_chat_parameters
    from app.model_catalog.thinking import resolve_thinking

    providers = []
    for row in visible_providers(db, account_id):
        reason = unavailable_reason(db, row, None, True)
        modalities = effective_chat_parameters(row)["input_modalities"]
        policy = resolve_thinking(row)
        providers.append({"id": str(row.id), "name": row.name, "model": row.model,
            "supports_images": "image" in modalities, "input_modalities": modalities,
            "supports_tools": policy.config.supports_tools, "thinking": policy.public(),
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


def request_binding(db, account_id, identifier, *, platform=False):
    lock_model_admission(db)
    db.get(User, account_id, with_for_update=True, populate_existing=True)
    row = lock_provider(db, identifier)
    if not platform and not row.published:
        raise HTTPException(403, "当前模型尚未发布")
    binding = db.scalar(select(LLMProviderConfig).where(
        LLMProviderConfig.account_id == account_id,
        LLMProviderConfig.site_provider_id == identifier))
    reason = unavailable_reason(db, row, binding, True, platform=platform)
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


def assert_available(identifier, connection_id=None, *, platform=False):
    from app.infra.db import SessionLocal
    from app.model_runtime.client import LLMConfigurationError, LLMNotExecutedError
    with SessionLocal() as db:
        row = db.get(SiteModelProvider, UUID(identifier))
        connection = (db.get(ModelConnection, UUID(connection_id)) if connection_id
            else connection_for(db, row) if row else None)
        if (row is None or not row.enabled or row.catalog_model.retired_at is not None
                or not connection or not connection.enabled):
            raise LLMConfigurationError("当前模型已停用，请选择其他模型")
        if not platform and not row.published:
            raise LLMNotExecutedError("当前模型尚未发布，请选择其他模型")


def migrate_connections(db, settings):
    """保留旧命令的安全回执，不再从工作区或环境自动创建模型。"""
    migration = db.get(ModelBillingSettings, 1)
    if migration and migration.connections_migrated:
        return 0
    raise ValueError("已停止自动迁移旧模型。请先添加标准模型，再在供应商管理中明确绑定上游模型 ID。存量未修改。")
