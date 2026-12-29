"""统一标准模型解析、供应商候选排序与有条件的安全回退。"""

from __future__ import annotations

from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from typing import Callable, TypeVar
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select

from app.billing.catalog_prices import CAPABILITIES, CHAT, LEGACY_CHAT, token_rates
from app.model_catalog.audio import AUDIO
from app.model_catalog import providers
from app.model_catalog.runtime_parameters import accepts_text, effective_chat_parameters
from app.model_catalog.thinking import ThinkingPolicy, ThinkingSelection, resolve_thinking, same_thinking_parameters, select_thinking
from app.models import CatalogModel, ModelBillingSettings, ModelConnection, SiteModelProvider, UserModelPolicy

T = TypeVar("T")
CHAT_PRICES = tuple(CHAT)


def accepts_input(input_modalities, supports_attachments, required, require_attachments):
    """一次请求必须由同一条线路承载全部实际输入。"""
    return required.issubset(input_modalities) and (not require_attachments or supports_attachments is not False)


@dataclass(frozen=True)
class RoutingQuote:
    """单个可用映射的运行时快照；禁止序列化或记录 api_key。"""

    model_id: UUID
    model_name: str
    model_version: int
    mapping_id: UUID
    mapping_version: int
    connection_id: UUID
    connection_version: int
    capability: str
    priority: int
    provider_name: str
    provider_model: str
    base_url: str
    api_key: str = field(repr=False, compare=False)
    timeout_seconds: float = 60
    api_protocol: str = "chat_completions"
    video_adapter: str | None = None
    supports_images: bool = False
    input_modalities: tuple[str, ...] | None = None
    thinking: ThinkingSelection | None = None
    thinking_policy: ThinkingPolicy | None = field(default=None, repr=False)
    context_capacity: int | None = None
    max_output_tokens: int | None = None
    max_input_tokens: int | None = None
    supports_attachments: bool | None = None
    supports_temperature: bool | None = None
    supports_structured_output: bool | None = None
    sale_quote: dict = field(default_factory=dict)
    sale_signature: str = ""
    estimated_cost: Decimal = field(default=Decimal("Infinity"), repr=False)
    embedding_revision: str | None = None
    embedding_dimension: int | None = None
    image_config: dict = field(default_factory=dict)
    platform: str = "custom"

    def chat_config(self, binding):
        """转换成既有对话运行时配置，标准模型身份与映射身份均保留。"""
        from app.model_runtime.client import ChatProviderConfig

        return ChatProviderConfig(
            base_url=self.base_url, api_key=self.api_key, model=self.provider_model,
            timeout_seconds=self.timeout_seconds,
            provider_id=str(binding.id), provider_key=binding.key,
            provider_name=self.provider_name, site_provider_id=str(self.mapping_id),
            thinking=self.thinking or select_thinking({}, 0),
            context_capacity=self.context_capacity, max_output_tokens=self.max_output_tokens,
            max_input_tokens=self.max_input_tokens, supports_attachments=self.supports_attachments,
            supports_temperature=self.supports_temperature, supports_structured_output=self.supports_structured_output,
            config_version=self.mapping_version, connection_id=str(self.connection_id),
            connection_version=self.connection_version, api_protocol=self.api_protocol,
            supports_images=self.supports_images, input_modalities=self.input_modalities,
            catalog_model_id=str(self.model_id),
            catalog_model_name=self.model_name,
            responses_websocket=self.api_protocol == "responses" and self.platform == "openai"
                and self.base_url.rstrip("/") in ("https://api.openai.com/v1", "https://api.openai.com/v1/responses"),
        )


class ProviderCallError(RuntimeError):
    """供应商调用异常。只有可证明请求未执行的错误可设置 retry_safe。"""

    def __init__(self, message: str, *, retry_safe: bool = False):
        super().__init__(message)
        self.retry_safe = retry_safe


def _decimal_cost(db, mapping: SiteModelProvider, capabilities: tuple[str, ...], spec_key=None) -> Decimal:
    """只用于内部候选排序，绝不进入用户报价或公开响应。"""
    from app.billing.catalog_prices import resolve_mapping_cost

    try:
        rates = [resolve_mapping_cost(db, mapping.id, key, spec_key=spec_key) for key in capabilities]
        total = sum(Decimal(str(row["cost_credits_per_unit"])) / row["cost_unit_size"]
                    if row.get("cost_credits_per_unit") is not None else min(
                        (Decimal(str(spec["credits_per_unit"])) / spec["unit_size"] for spec in row.get("specs", ())),
                        default=Decimal("Infinity")) for row in rates)
        return total if total.is_finite() else Decimal("Infinity")
    except (HTTPException, KeyError, InvalidOperation, TypeError, ValueError, ZeroDivisionError):
        return Decimal("Infinity")


def _sale_quote(db, account_id, catalog, mapping, capabilities, spec_key=None):
    """解析只影响用户结算的标准模型报价；成本不参与签名。"""
    from app.billing.catalog_prices import price_for, rate, resolve_model_quote
    from app.billing.workspace import context_for_workspace

    context = context_for_workspace(db, account_id)
    result = {}
    for key in capabilities:
        legacy = price_for(mapping.legacy_prices, key)
        price = legacy or price_for(catalog.prices, key)
        if key not in AUDIO and spec_key is None and price and price.get("unit") == "spec":
            quote = rate(price, Decimal(1) if legacy else catalog.sales_multiplier)
            if not quote or not quote["specs"]:
                raise HTTPException(503, "模型价格尚未配置")
            result[key] = {**quote, "account_multiplier_percent": context["multiplier_percent"]}
        else:
            result[key] = resolve_model_quote(db, account_id, catalog.id, key, context=context,
                                              mapping_id=mapping.id, spec_key=spec_key)
    return result


def _sale_signature(quote, *, normalize_chat_tokens=False) -> str:
    """仅以用户销售价相关数据构造稳定签名，不含成本、连接或凭据。"""
    import hashlib
    import json

    safe = {capability: {key: price[key] for key in ("unit", "unit_size", "credits_per_unit", "account_multiplier_percent")
                        if key in price} for capability, price in quote.items()}
    normalize_chat_tokens = normalize_chat_tokens or any(
        price.get("context_tiers") and token_rates(price)[1] for capability, price in quote.items()
        if capability in CHAT_PRICES and price["unit"] == "tokens")
    for capability, price in quote.items():
        if normalize_chat_tokens and capability in CHAT_PRICES and price["unit"] == "tokens":
            # 目录价与历史映射价可能采用不同单位量；同一实际单价不能丢失主备线路。
            safe[capability].pop("unit_size")
            base, tiers = token_rates(price)
            safe[capability]["credits_per_unit"] = str(base)
            if tiers:
                safe[capability]["context_tiers"] = [(threshold, str(value)) for threshold, value in tiers]
        if price.get("specs") and not price.get("spec_key"):
            safe[capability]["specs"] = sorted((spec["key"], spec["unit_size"], spec["credits_per_unit"])
                                               for spec in price["specs"])
    encoded = json.dumps(safe, sort_keys=True, ensure_ascii=False, default=str, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def resolve_candidates(
    db, *, capability: str, account_id: UUID, model_id: UUID | None = None,
    preferred_mapping_id: UUID | None = None, mapping_scope: set[UUID] | None = None,
    pricing_signature: str | None = None, platform: bool = False, spec_key: str | None = None,
    required_input_modalities=(), require_attachments: bool = False, require_tools: bool = False,
) -> list[RoutingQuote]:
    """按用户标准模型与能力解析可用映射；固定映射时不允许静默换线。"""
    if capability not in CAPABILITIES:
        raise HTTPException(422, "不支持的模型能力")
    if preferred_mapping_id is not None:
        mapping = db.get(SiteModelProvider, preferred_mapping_id)
        if mapping is None or (model_id is not None and mapping.model_id != model_id):
            raise HTTPException(409, "已绑定的模型映射不可用")
        model_id = mapping.model_id
        mapping_scope = {preferred_mapping_id} if mapping_scope is None else mapping_scope & {preferred_mapping_id}
    if model_id is None:
        if not platform:
            raise HTTPException(422, "请选择模型")
        # 平台能力必须由管理员明确选定标准模型，不能以供应商优先级跨模型换价。
        raise HTTPException(404, "站点尚未选择此能力的标准模型")

    catalog = db.get(CatalogModel, model_id)
    if catalog is None or catalog.retired_at is not None:
        raise HTTPException(404, "未找到该标准模型")
    if capability not in (catalog.capabilities or []):
        raise HTTPException(422, "当前标准模型不支持所需能力")
    price_keys = CHAT_PRICES if capability == "chat" else (capability,)

    stmt = select(SiteModelProvider).where(SiteModelProvider.model_id == model_id,
                                            SiteModelProvider.enabled.is_(True))
    if not platform:
        stmt = stmt.where(SiteModelProvider.published.is_(True))
    if mapping_scope is not None:
        if not mapping_scope:
            raise HTTPException(503, "已绑定的模型映射不可用")
        stmt = stmt.where(SiteModelProvider.id.in_(mapping_scope))
    mappings = db.scalars(stmt).all()
    candidates = []
    required_input_modalities = frozenset(required_input_modalities)
    from app.model_catalog.shared_providers import configured_capabilities, effective_protocol
    from app.model_catalog.video import adapter_for
    from app.model_runtime.responses import validate_thinking
    from .capabilities import effective_image_config

    for mapping in mappings:
        supported = mapping.capabilities or catalog.capabilities
        if capability not in (supported or []):
            continue
        # 迁移期间仍遵守各能力已有的启用标志。
        params = effective_chat_parameters(mapping) if capability == "chat" else {}
        if capability == "chat":
            from app.model_catalog.connections import CHAT_PROTOCOLS

            if not mapping.supports_chat or mapping.chat_protocol not in CHAT_PROTOCOLS or not accepts_text(params):
                continue
        if capability in ("image_generation", "image_edit"):
            key = "generate" if capability == "image_generation" else "edit"
            if not effective_image_config(mapping).get(key):
                continue
        connection = db.get(ModelConnection, mapping.connection_id)
        if (connection is None or not connection.enabled or not connection.encrypted_api_key
                or not connection.base_url or not mapping.model):
            continue
        if capability not in configured_capabilities(mapping, connection):
            continue
        try:
            api_key = providers._decrypt_api_key(connection.encrypted_api_key)
        except (providers.mcp_client.MCPError, TypeError, ValueError):
            continue
        if not api_key:
            continue
        try:
            policy = None
            if capability == "chat":
                policy = resolve_thinking(mapping, parameters=params)
                validate_thinking(mapping.chat_protocol, policy.select())
            sale = _sale_quote(db, account_id, catalog, mapping, price_keys, spec_key)
        except (TypeError, ValueError):
            continue
        except HTTPException as exc:
            if exc.status_code == 503:
                continue
            raise
        normalize = capability == "chat" and (catalog.source_metadata or {}).get("source") == "models.dev"
        signature = _sale_signature(sale, normalize_chat_tokens=normalize)
        if pricing_signature is not None and signature != pricing_signature:
            if capability != "chat" or pricing_signature != _sale_signature(
                    {key: sale[key] for key in LEGACY_CHAT}, normalize_chat_tokens=normalize):
                continue
        candidates.append((mapping, connection, api_key, policy, sale, signature, params,
                           _decimal_cost(db, mapping, price_keys, spec_key)))

    # 固定映射不回退；其余按优先级降序、标准化成本升序和 UUID 稳定排序。
    candidates.sort(key=lambda item: (-item[0].priority, item[-1], str(item[0].id)))
    if capability == "chat" and not platform and len({item[5] for item in candidates}) > 1:
        from app.models import LLMProviderConfig
        previous = set(db.scalars(select(LLMProviderConfig.site_provider_id).where(
            LLMProviderConfig.account_id == account_id, LLMProviderConfig.active.is_(True),
            LLMProviderConfig.enabled.is_(True))))
        # 未确认统一旧售价前，不以优先级排序静默改变账号已有报价。
        candidates.sort(key=lambda item: item[0].id not in previous)
    result = []
    selected_signature = candidates[0][5] if candidates else None
    for mapping, connection, api_key, policy, sale, signature, params, cost in candidates:
        if signature != selected_signature:
            # 尚未确认异价的历史映射不能接替当前报价。
            continue
        if capability == "chat" and (not accepts_input(params["input_modalities"], params.get("supports_attachments"),
                                                       required_input_modalities, require_attachments)
                                     or (require_tools and not policy.config.supports_tools)):
            continue
        result.append(RoutingQuote(
            model_id=catalog.id, model_name=catalog.name, model_version=catalog.version,
            mapping_id=mapping.id, mapping_version=mapping.version,
            connection_id=connection.id, connection_version=connection.version,
            capability=capability, priority=int(mapping.priority or 0),
            provider_name=mapping.name, provider_model=mapping.model,
            base_url=connection.base_url, api_key=api_key,
            timeout_seconds=connection.timeout_seconds,
            api_protocol=effective_protocol(mapping, connection, capability),
            video_adapter=adapter_for(mapping, connection) if capability in ("video_generation", "video_edit") else None,
            supports_images="image" in params.get("input_modalities", ()),
            thinking=policy.select() if policy else None, thinking_policy=policy,
            input_modalities=tuple(params["input_modalities"]) if capability == "chat" else None,
            context_capacity=params.get("context_window"), max_input_tokens=params.get("max_input_tokens"),
            max_output_tokens=params.get("max_output_tokens"), supports_attachments=params.get("supports_attachments"),
            supports_temperature=params.get("supports_temperature"), supports_structured_output=params.get("supports_structured_output"),
            sale_quote=sale if capability == "chat" else sale[capability], sale_signature=signature, estimated_cost=cost,
            embedding_revision=mapping.embedding_revision, embedding_dimension=mapping.embedding_dimension,
            image_config=effective_image_config(mapping) if capability in ("image_generation", "image_edit") else {}, platform=connection.platform,
        ))
    if not result:
        raise HTTPException(409 if pricing_signature else 503, "当前模型服务或报价不可用，请重新选择")
    return result


def catalog_model_id(db, value):
    if not value:
        return None
    try:
        identifier = UUID(str(value))
    except ValueError:
        return None
    model = db.get(CatalogModel, identifier)
    if model is not None and model.retired_at is None:
        return identifier
    mapping = db.get(SiteModelProvider, identifier)
    return mapping.model_id if mapping and mapping.catalog_model.retired_at is None else None


def select_compatible_thinking(quote, option_id, selected):
    """候选必须接受同一公开选项，并保持实际思考参数。"""
    from app.model_runtime.responses import validate_thinking

    try:
        thinking = quote.thinking_policy.select(option_id)
        validate_thinking(quote.api_protocol, thinking)
    except (HTTPException, ValueError):
        return None
    return thinking if same_thinking_parameters(selected, thinking) else None


def input_modality_profiles(candidates, option_id=None):
    """从已报价候选计算输入组合，按选线顺序去重，不重新查询。"""
    selected = candidates[0].thinking_policy.select(option_id)
    profiles = {}
    for quote in candidates:
        thinking = select_compatible_thinking(quote, option_id, selected)
        if thinking is not None:
            profiles[(quote.input_modalities, quote.supports_attachments is not False, thinking.supports_tools)] = None
    return [{"input_modalities": list(modalities), "supports_attachments": attachments, "supports_tools": tools}
            for modalities, attachments, tools in profiles]


def public_models(db, account_id, *, capabilities=None):
    """公开标准模型、销售单价及通用对话能力；不暴露映射。"""
    from app.billing.catalog_prices import public_prices

    policy = db.get(UserModelPolicy, account_id)
    models = []
    for catalog in db.scalars(select(CatalogModel).where(CatalogModel.retired_at.is_(None)).order_by(CatalogModel.name, CatalogModel.id)):
        item = {"id": str(catalog.id), "name": catalog.name, "model_key": catalog.model_key, "version": catalog.version,
                "capabilities": [], "prices": {}, "available": True}
        for capability in catalog.capabilities or []:
            if capabilities is not None and capability not in capabilities:
                continue
            try:
                candidates = resolve_candidates(db, account_id=account_id, model_id=catalog.id, capability=capability)
                top = candidates[0]
            except HTTPException as exc:
                if exc.status_code not in (409, 503):
                    raise
                continue
            item["capabilities"].append(capability)
            mapping = db.get(SiteModelProvider, top.mapping_id)
            if capability in AUDIO:
                config = (mapping.technical_parameters or {})["audio"]
                item.setdefault("audio", {})[capability] = {
                    key: value for key, value in config.items() if key != "protocol"}
            prices = public_prices(catalog, policy.billing_multiplier_percent if policy else 100, mapping=mapping)
            if capability in prices:
                item["prices"][capability] = prices[capability]
            if capability == "chat":
                thinking = top.thinking_policy.public()
                item.update(supports_images=top.supports_images, supports_tools=top.thinking.supports_tools,
                            input_modalities=list(top.input_modalities), output_modalities=["text"],
                            input_modality_options=input_modality_profiles(candidates),
                            input_modality_options_by_thinking_option={option["id"]: input_modality_profiles(candidates, option["id"])
                                                                       for option in thinking["options"]},
                            supports_attachments=top.supports_attachments, max_input_tokens=top.max_input_tokens,
                            thinking=thinking, context_capacity=top.context_capacity,
                            max_output_tokens=top.max_output_tokens)
        if item["capabilities"]:
            models.append(item)
    settings = db.get(ModelBillingSettings, 1)
    default = catalog_model_id(db, policy.default_model if policy is not None else settings.default_provider_id if settings else None)
    default = next((item["id"] for item in models if item["id"] == str(default) and "chat" in item["capabilities"]), None)
    return {"default_model_id": default, "models": models}


def execute_with_fallback(candidates: list[RoutingQuote], invoke: Callable[[RoutingQuote], T]) -> T:
    """只在异常明确声明请求未执行时切换；默认永不重放。"""
    for index, quote in enumerate(candidates):
        try:
            return invoke(quote)
        except ProviderCallError as exc:
            if not exc.retry_safe or index == len(candidates) - 1:
                raise
    raise RuntimeError("没有可执行的模型候选")
