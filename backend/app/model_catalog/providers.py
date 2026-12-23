"""Shared provider credential helpers used by site-managed model bindings."""
from urllib.parse import urlparse
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select
from app.integrations import mcp_client
from app.model_runtime.client import ChatProviderConfig


def validate_base_url(value):
    parsed = urlparse(value.strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise HTTPException(422, "供应商地址必须是不含凭据、查询参数的 HTTP 或 HTTPS URL")
    return value.strip().rstrip("/")


def _encrypt_api_key(value):
    try:
        return mcp_client.encrypt_headers({"api_key": value})
    except mcp_client.MCPError as exc:
        raise HTTPException(503, "尚未配置服务端凭据加密密钥") from exc


def _decrypt_api_key(value):
    return mcp_client.decrypt_headers(value).get("api_key", "")


def connection_ready(connection):
    """仅返回线路配置是否完整，不在计费域传递凭据。"""
    try:
        key = (connection.encrypted_api_key and validate_base_url(connection.base_url)
               and _decrypt_api_key(connection.encrypted_api_key))
        return isinstance(key, str) and bool(key.strip())
    except (HTTPException, mcp_client.MCPError, AttributeError, TypeError, ValueError):
        return False


def image_transport_key(connection):
    """读取已通过线路绑定校验的图片调用凭据。"""
    return _decrypt_api_key(connection.encrypted_api_key)


def frozen_image_key(task):
    """读取旧版排队图片任务的冻结凭据。"""
    return _decrypt_api_key(task.encrypted_credentials)


def lock_model_admission(db):
    """在冻结线路和提交在途记录前，与管理员归档事务互斥。"""
    from app.models import ModelBillingSettings

    db.scalar(select(ModelBillingSettings.id).where(ModelBillingSettings.id == 1).with_for_update(read=True))


def refresh_chat_credentials(db, config):
    """Accept a rotated key only for the pinned model binding and endpoint."""
    from dataclasses import replace
    from app.models import ModelConnection, SiteModelProvider
    if not config.site_provider_id or not config.connection_id:
        return None
    model = db.get(SiteModelProvider, UUID(config.site_provider_id))
    connection = db.get(ModelConnection, UUID(config.connection_id))
    if (not model or not model.enabled or not model.published or not connection or not connection.enabled
            or model.connection_id != connection.id or model.version != config.config_version
            or connection.base_url != config.base_url or connection.version <= config.connection_version):
        return None
    try:
        key = _decrypt_api_key(connection.encrypted_api_key)
    except (mcp_client.MCPError, TypeError, ValueError):
        return None
    if not key or key == config.api_key:
        return None
    return replace(config, api_key=key, connection_version=connection.version)


def request_provider_config(db, account_id, site_provider_id, thinking_option_id=None, thinking_config_version=None,
                            *, platform=False):
    from app.model_catalog.shared_providers import request_binding
    from app.model_catalog.connections import lock_connection
    from app.model_catalog.thinking import resolve_thinking
    from app.model_catalog.runtime_parameters import effective_chat_parameters
    row, shared = request_binding(db, account_id, site_provider_id, platform=platform)
    connection = lock_connection(db, shared.connection_id)
    from app.model_runtime.responses import validate_thinking
    params = effective_chat_parameters(shared)
    try:
        thinking = resolve_thinking(shared, parameters=params).select(thinking_option_id, thinking_config_version)
        validate_thinking(shared.chat_protocol, thinking)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    try:
        api_key = _decrypt_api_key(connection.encrypted_api_key)
    except Exception as exc:
        raise HTTPException(503, "模型服务尚未就绪，请联系站点管理员") from exc
    if not api_key:
        raise HTTPException(503, "模型服务尚未就绪，请联系站点管理员")
    return ChatProviderConfig(base_url=connection.base_url, api_key=api_key, model=shared.model,
        timeout_seconds=connection.timeout_seconds, provider_id=str(row.id), provider_key=row.key,
        provider_name=shared.name, site_provider_id=str(shared.id), thinking=thinking,
        context_capacity=params.get("context_window"), max_input_tokens=params.get("max_input_tokens"),
        max_output_tokens=params.get("max_output_tokens"), supports_attachments=params.get("supports_attachments"),
        supports_temperature=params.get("supports_temperature"), supports_structured_output=params.get("supports_structured_output"),
        config_version=shared.version, connection_id=str(connection.id), connection_version=connection.version,
        api_protocol=shared.chat_protocol, supports_images="image" in params["input_modalities"],
        input_modalities=tuple(params["input_modalities"]),
        responses_websocket=shared.chat_protocol == "responses" and connection.platform == "openai"
         and connection.base_url.rstrip("/") in ("https://api.openai.com/v1", "https://api.openai.com/v1/responses"))


def request_chat_config(db, account_id, model_id, thinking_option_id=None, thinking_config_version=None,
                        *, bind=True, required_input_modalities=(), require_attachments=False, require_tools=False):
    """以标准模型选择等价映射，只在提交请求时创建内部工作区计量引用。"""
    from dataclasses import replace
    from types import SimpleNamespace

    from app.model_catalog.routing import accepts_input, resolve_candidates, select_compatible_thinking
    from app.model_catalog.thinking import resolve_thinking
    from app.models import LLMProviderConfig, SiteModelProvider, User

    if bind:
        lock_model_admission(db)
        db.get(User, account_id, with_for_update=True)
    candidates = resolve_candidates(db, account_id=account_id, model_id=model_id, capability="chat")
    advertised = candidates[0]
    selected = advertised.thinking_policy.select(thinking_option_id, thinking_config_version)
    required = frozenset(required_input_modalities)
    configs = []
    for quote in candidates:
        if not accepts_input(quote.input_modalities, quote.supports_attachments, required, require_attachments):
            continue
        mapping = db.get(SiteModelProvider, quote.mapping_id, populate_existing=True)
        if mapping is None or mapping.version != quote.mapping_version:
            raise HTTPException(409, "模型配置已更新，请重新提交")
        try:
            policy = resolve_thinking(mapping)
            if policy != quote.thinking_policy:
                raise HTTPException(409, "模型思考配置已更新，请重新提交")
        except (HTTPException, ValueError) as exc:
            if configs or quote is not advertised:
                continue
            if isinstance(exc, HTTPException):
                raise
            raise HTTPException(422, str(exc)) from None
        thinking = select_compatible_thinking(quote, thinking_option_id, selected)
        if thinking is None or (require_tools and not thinking.supports_tools):
            continue
        config = replace(quote, thinking=thinking)
        if configs:
            first = configs[0]
            if not equivalent_chat_route(first, config):
                continue
        if bind:
            binding = db.scalar(select(LLMProviderConfig).where(LLMProviderConfig.account_id == account_id,
                LLMProviderConfig.site_provider_id == mapping.id))
            if binding is None:
                binding = LLMProviderConfig(account_id=account_id, site_provider_id=mapping.id,
                    key=f"shared-{mapping.id}", name=mapping.name, base_url="", model=mapping.model,
                    encrypted_api_key="", enabled=True, active=False)
                db.add(binding)
                db.flush()
        else:
            binding = SimpleNamespace(id=None, key=None)
        configs.append(config.chat_config(binding))
    if not configs:
        if require_tools:
            raise HTTPException(503, "当前模型没有能同时处理所需工具、附件和思考设置的同价线路，请更换模型")
        raise HTTPException(503, "当前模型没有可处理这些附件和思考设置的同价线路，请更换模型或移除附件")
    return replace(configs[0], fallback_configs=tuple(configs[1:]))


def equivalent_chat_route(primary, candidate):
    """不改变协议、思考语义或能力；实际输入与输出是否可承载在发送前检查。"""
    def semantics(config):
        thinking = config.thinking
        return (config.api_protocol, thinking.adapter, thinking.kind, thinking.value,
                thinking.supports_tools, thinking.stream_only, thinking.always_thinking, thinking.source,
                 config.supports_attachments is not False,
                config.supports_temperature is not False, config.supports_structured_output is not False)

    return semantics(primary) == semantics(candidate)


def constrain_chat_fallback(primary, candidate):
    """主备共享冻结预算，实际选线可因更小的物理窗口进一步收紧。"""
    from dataclasses import replace

    limits = {}
    for key in ("context_capacity", "max_input_tokens", "max_output_tokens"):
        values = [value for value in (getattr(primary, key), getattr(candidate, key)) if value is not None]
        limits[key] = min(values) if values else None
    modalities = tuple(value for value in primary.effective_input_modalities
                       if value in candidate.effective_input_modalities)
    return replace(candidate, input_modalities=modalities, **limits)


def load_chat_key(db, config):
    """只读取匹配原快照的有效连接密钥；不把密钥存进排队载荷。"""
    from dataclasses import replace
    from app.models import ModelConnection, SiteModelProvider
    from app.model_runtime.client import LLMNotExecutedError

    mapping = db.get(SiteModelProvider, UUID(config.site_provider_id), populate_existing=True)
    connection = db.get(ModelConnection, UUID(config.connection_id), populate_existing=True)
    if (not mapping or not mapping.enabled or not mapping.published or mapping.version != config.config_version
            or mapping.catalog_model.retired_at is not None
            or str(mapping.model_id) != config.catalog_model_id or mapping.connection_id != UUID(config.connection_id)
            or not connection or not connection.enabled or connection.base_url != config.base_url):
        raise LLMNotExecutedError("当前模型服务配置已变更，请稍后重试")
    try:
        key = _decrypt_api_key(connection.encrypted_api_key)
    except (mcp_client.MCPError, TypeError, ValueError):
        key = ""
    if not key:
        raise LLMNotExecutedError("当前模型服务暂不可用，请稍后重试")
    return replace(config, api_key=key)
