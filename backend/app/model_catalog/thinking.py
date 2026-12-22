"""Validated model capabilities and immutable request-scoped thinking settings."""
from dataclasses import dataclass
from hashlib import sha256
import json
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictInt, StrictStr, model_validator

EFFORTS = {
    "deepseek": ("disabled", "low", "high", "max"),
    "openai": ("none", "minimal", "low", "medium", "high", "xhigh", "max"),
    "bailian": ("low", "medium", "high"),
    "gemini": ("minimal", "low", "medium", "high"),
}

# 官方 Astra 文档和推理指南列出可用等级，但没有承诺此型号的默认等级。
# https://developers.openai.com/api/docs/models/gpt-6.3-astra
# https://developers.openai.com/api/docs/guides/reasoning
ASTRA_EFFORTS = ("low", "medium", "high", "xhigh", "max")
VERIFIED_EFFORTS = {("openai/gpt-6.3-astra", protocol): ASTRA_EFFORTS
                    for protocol in ("chat_completions", "responses")}
EFFORT_LABELS = dict(zip(ASTRA_EFFORTS, ("低", "中", "高", "超高", "最高")))
_SAVED_THINKING = object()


class ThinkingOption(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    id: str = Field(pattern=r"^[a-z0-9][a-z0-9_-]{0,39}$")
    label: str = Field(min_length=1, max_length=40)
    value: StrictStr | StrictInt


class ThinkingConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["unconfigured", "unsupported", "fixed", "toggle", "effort", "budget"] = "unconfigured"
    adapter: Literal["none", "deepseek", "bailian", "openai", "anthropic", "gemini"] = "none"
    options: list[ThinkingOption] = Field(default_factory=list, max_length=10)
    default_option_id: str | None = None
    budget_min: int = Field(default=1, ge=1, le=2_147_483_647, strict=True)
    budget_max: int = Field(default=32768, ge=1, le=2_147_483_647, strict=True)
    supports_tools: bool = True
    stream_only: bool = False
    always_thinking: bool = False

    @model_validator(mode="after")
    def valid_capability(self):
        if self.kind in ("unconfigured", "unsupported"):
            if self.adapter != "none" or self.options or self.default_option_id or self.stream_only or self.always_thinking:
                raise ValueError("未配置或不支持时不能设置适配器和选项")
            return self
        if self.adapter == "none":
            raise ValueError("请选择接口适配器")
        if self.adapter == "anthropic" and self.kind not in ("toggle", "budget"):
            raise ValueError("Anthropic 思考请选择开关或 Token 预算")
        if self.stream_only and self.adapter != "bailian":
            raise ValueError("仅百炼适配器支持仅流式模式")
        if self.always_thinking and (self.adapter != "bailian" or self.kind == "toggle"):
            raise ValueError("固定开启仅适用于百炼的固定思考、等级或预算")
        if self.kind == "fixed":
            if self.options or self.default_option_id:
                raise ValueError("固定思考不接受可选档位")
            return self
        if self.adapter == "openai" and self.kind != "effort":
            raise ValueError("OpenAI 适配器仅支持等级或固定思考")
        if self.kind == "budget" and self.adapter not in ("bailian", "anthropic", "gemini"):
            raise ValueError("此适配器不支持思考预算")
        ids = [option.id for option in self.options]
        values = [option.value for option in self.options]
        if not ids or len(ids) != len(set(ids)) or len(values) != len(set(values)):
            raise ValueError("选项标识和实际参数不可重复")
        if self.default_option_id is not None and self.default_option_id not in ids:
            raise ValueError("默认选项必须来自已配置选项")
        if self.kind == "toggle" and set(values) != {"enabled", "disabled"}:
            raise ValueError("开关必须包含 enabled 和 disabled")
        if self.kind == "effort" and any(value not in EFFORTS[self.adapter] for value in values):
            raise ValueError("包含适配器不支持的思考等级")
        if self.always_thinking and "disabled" in values:
            raise ValueError("始终思考的模型不能配置关闭选项")
        if self.kind == "budget":
            if self.budget_min > self.budget_max or any(
                type(value) is not int or not self.budget_min <= value <= self.budget_max for value in values
            ):
                raise ValueError("预算必须为模型支持范围内的整数")
        return self


@dataclass(frozen=True)
class ThinkingSelection:
    adapter: str = "none"
    kind: str = "unconfigured"
    option_id: str | None = None
    label: str | None = None
    value: str | int | None = None
    version: int = 0
    supports_tools: bool = True
    stream_only: bool = False
    always_thinking: bool = False
    source: str | None = None

    def parameters(self):
        if self.adapter == "none" or (self.kind in ("toggle", "effort", "budget") and self.value is None):
            return {}
        if self.adapter == "anthropic":
            return {"thinking": {"type": "disabled"}} if self.value == "disabled" else {
                "thinking": {"type": "enabled", "budget_tokens": self.value if self.kind == "budget" else 1024}}
        if self.adapter == "gemini":
            config = {"includeThoughts": self.value != "disabled"}
            if self.kind == "budget":
                config["thinkingBudget"] = self.value
            elif self.kind == "effort":
                config["thinkingLevel"] = str(self.value).upper()
            elif self.value == "disabled":
                config["thinkingBudget"] = 0
            return {"thinkingConfig": config}
        if self.adapter == "deepseek":
            result = {"thinking": {"type": "disabled" if self.value == "disabled" else "enabled"}}
            if self.kind == "effort" and self.value != "disabled":
                result["reasoning_effort"] = self.value
            return result
        if self.adapter == "openai":
            return {"reasoning_effort": self.value} if self.kind == "effort" else {}
        result = {} if self.kind == "fixed" or self.always_thinking else {"enable_thinking": self.value != "disabled"}
        if self.kind == "budget":
            result["thinking_budget"] = self.value
        if self.kind == "effort":
            result["reasoning_effort"] = self.value
        return result

    @property
    def continuation_required(self):
        return self.adapter == "deepseek" and self.value != "disabled"

    @property
    def displays_reasoning(self):
        return self.adapter in ("deepseek", "bailian", "anthropic", "gemini") and self.kind != "unsupported"

    def snapshot(self):
        if self.kind in ("unconfigured", "unsupported") and self.source != "provider_default":
            return None
        return {"option_id": self.option_id, "label": self.label or "固定思考",
                 "config_version": self.version, "kind": self.kind}


def public_capability(raw, version):
    config = ThinkingConfig.model_validate(raw or {})
    return {"kind": config.kind, "version": version, "default_option_id": config.default_option_id,
             "source": "unconfigured" if config.kind == "unconfigured" else "manual",
            "options": [{"id": item.id, "label": item.label,
                         "detail": f"{item.value} Token" if config.kind == "budget" else str(item.value)}
                        for item in config.options]}


def select_thinking(raw, version, option_id=None, expected_version=None, *, source=None):
    config = ThinkingConfig.model_validate(raw or {})
    if expected_version is not None and expected_version != version:
        raise HTTPException(409, "模型思考配置已更新，请重新加载模型并确认思考设置")
    if config.kind in ("unconfigured", "unsupported", "fixed") and option_id is not None:
        raise HTTPException(422, "当前模型不接受思考选项")
    chosen = option_id if option_id is not None else config.default_option_id
    option = next((item for item in config.options if item.id == chosen), None)
    if chosen is not None and option is None:
        raise HTTPException(422, "当前模型不支持所选思考设置")
    return ThinkingSelection(
        adapter=config.adapter, kind=config.kind, option_id=chosen,
        label=option.label if option else "跟随供应商" if config.kind in ("toggle", "effort", "budget")
            or source == "provider_default" else None, value=option.value if option else None,
        version=version, supports_tools=config.supports_tools, stream_only=config.stream_only,
        always_thinking=config.always_thinking, source=source)


@dataclass(frozen=True)
class ThinkingPolicy:
    config: ThinkingConfig
    source: str
    version: int

    def public(self):
        return {**public_capability(self.config, self.version), "source": self.source}

    def select(self, option_id=None, expected_version=None):
        return select_thinking(self.config, self.version, option_id, expected_version, source=self.source)


def same_thinking_parameters(first, second):
    """初始选线不能改变用户所选思考语义；工具能力由该条线路单独检查。"""
    return ((first.adapter, first.kind, first.value, first.always_thinking, first.stream_only)
            == (second.adapter, second.kind, second.value, second.always_thinking, second.stream_only))


def resolve_thinking(mapping, *, parameters=None, raw=_SAVED_THINKING, validate_override=False):
    """解析实际策略；读取不会改写已保存的手动设置。"""
    from app.model_catalog.runtime_parameters import effective_parameters

    params = effective_parameters(mapping) if parameters is None else parameters
    saved = mapping.thinking_config if raw is _SAVED_THINKING else raw
    config = ThinkingConfig.model_validate(saved or {})
    original = config
    model = mapping.catalog_model
    standard = ThinkingConfig.model_validate((getattr(model, "technical_parameters", None) or {}).get("thinking") or {})
    verified = VERIFIED_EFFORTS.get((model.canonical_model_id, mapping.chat_protocol))
    if params.get("supports_reasoning") is False or standard.kind == "unsupported":
        if validate_override and config.adapter != "none":
            raise ValueError("标准模型或线路不支持思考；请移除思考适配器")
        source = "restricted"
        config = ThinkingConfig(kind="unsupported", supports_tools=config.supports_tools)
    elif config.kind == "unconfigured":
        if standard.kind != "unconfigured":
            source = "inherited"
            config = standard.model_copy(update={"supports_tools": standard.supports_tools and config.supports_tools})
            if verified and config.kind == "effort" and config.adapter == "openai":
                options = [o for o in config.options if o.value in verified]
                default = config.default_option_id if any(o.id == config.default_option_id for o in options) else None
                config = (config.model_copy(update={"options": options, "default_option_id": default}) if options
                          else ThinkingConfig(kind="unsupported", supports_tools=config.supports_tools))
        elif verified:
            source = "inherited"
            config = ThinkingConfig(kind="effort", adapter="openai", supports_tools=config.supports_tools,
                options=[ThinkingOption(id=value, label=EFFORT_LABELS[value], value=value) for value in verified])
        else:
            # 公开结构化能力标记只表明推理支持，不给出协议档位或默认值。
            source = "provider_default" if params.get("supports_reasoning") is True else "unconfigured"
    else:
        source = "manual"
        if standard.kind == config.kind and standard.options:
            allowed_values = {option.value for option in standard.options}
            options = [option for option in config.options if option.value in allowed_values]
            if validate_override and len(options) != len(config.options):
                raise ValueError("线路思考等级超出标准模型范围")
            default = config.default_option_id if any(o.id == config.default_option_id for o in options) else None
            config = (config.model_copy(update={"options": options, "default_option_id": default}) if options
                      else ThinkingConfig(kind="unsupported", supports_tools=config.supports_tools))
        if verified and config.adapter == "openai" and config.kind == "effort":
            allowed = [option for option in config.options if option.value in verified]
            if len(allowed) != len(config.options):
                if validate_override:
                    raise ValueError("包含此标准模型不支持的思考等级")
                default = config.default_option_id if any(option.id == config.default_option_id for option in allowed) else None
                config = (config.model_copy(update={"options": allowed, "default_option_id": default}) if allowed
                          else ThinkingConfig(kind="unconfigured", supports_tools=config.supports_tools))
                if not allowed:
                    source = "provider_default"
    config = config.model_copy(update={"supports_tools": config.supports_tools and params.get("supports_tools") is not False})
    version = mapping.thinking_version or 0
    if source not in ("manual", "unconfigured") or config != original:
        # 回执存储为 PostgreSQL INTEGER；高位保留给派生版本，价格等无关修改不使档位失效。
        payload = json.dumps([str(mapping.id), version, mapping.chat_protocol, source,
                              config.model_dump(mode="json")], ensure_ascii=True, sort_keys=True).encode()
        version = (1 << 30) | (int.from_bytes(sha256(payload).digest()[:4], "big") & ((1 << 30) - 1))
    return ThinkingPolicy(config, source, version)


def encrypt_continuation(config, messages):
    if not config.continuation_required:
        return None
    from app.files.image_reading import persisted_model_images
    from app.integrations.mcp_client import encrypt_headers
    # This is an audit copy. Keep complete image bytes in the authoritative
    # context window, and scrub only the separately serialized continuation.
    return encrypt_headers({"continuation": json.dumps({
        "provider": config.site_provider_id, "model": config.model,
        "protocol": config.api_protocol, "connection": config.connection_id,
        "adapter": config.thinking.adapter, "messages": persisted_model_images(messages),
    }, ensure_ascii=True)})


def history_message(row, config, skill_versions=None):
    if row.role == "user" and getattr(row, "attachments", None):
        from app.conversations.attachments import historical_user_content
        return [{"role": "user", "content": historical_user_content(row)}]
    if row.role == "assistant" and row.encrypted_continuation and config.continuation_required:
        from app.integrations.mcp_client import decrypt_headers, MCPError
        from app.model_runtime.client import LLMConfigurationError
        try:
            private = json.loads(decrypt_headers(row.encrypted_continuation)["continuation"])
        except (MCPError, ValueError, KeyError) as exc:
            raise LLMConfigurationError("历史模型上下文无法恢复，请联系管理员或新建对话") from exc
        if (private.get("provider") == config.site_provider_id and private.get("model") == config.model
                and private.get("adapter") == config.thinking.adapter):
            if (private.get("protocol", "chat_completions") == config.api_protocol
                    and private.get("connection", config.connection_id) == config.connection_id):
                from app.files.image_reading import persisted_model_images
                messages = persisted_model_images(private["messages"])
                allowed_skills = dict(skill_versions) if skill_versions is not None else None
                for message in messages:
                    for call in message.get("tool_calls") or []:
                        name = call.get("function", {}).get("name", "")
                        if name == "read_skill_file":
                            return [{"role": row.role, "content": row.content}]
                        if name.startswith("mcp_"):
                            result = next((item for item in messages if item.get("role") == "tool"
                                and item.get("tool_call_id") == call.get("id")), None)
                            try:
                                binding = json.loads(result["content"]).get("_extension", {}) if result else {}
                            except (ValueError, TypeError, AttributeError):
                                binding = {}
                            if (allowed_skills is None or allowed_skills.get(name) != binding.get("version")
                                    or binding.get("tool") != name):
                                return [{"role": row.role, "content": row.content}]
                        if name in ("load_skill", "read_skill_resource"):
                            result = next((item for item in messages if item.get("role") == "tool"
                                and item.get("tool_call_id") == call.get("id")), None)
                            try:
                                loaded = json.loads(result["content"]) if result else {}
                            except (ValueError, TypeError):
                                loaded = {}
                            if (not isinstance(loaded, dict) or not isinstance(loaded.get("id"), str)
                                    or type(loaded.get("version")) is not int
                                    or allowed_skills is not None and allowed_skills.get(loaded["id"]) != loaded["version"]):
                                return [{"role": row.role, "content": row.content}]
                return messages
    return [{"role": row.role, "content": row.content}]


def encrypt_display_thinking(blocks):
    if not blocks:
        return None
    from app.integrations.mcp_client import encrypt_headers
    return encrypt_headers({"display_thinking": json.dumps(blocks, ensure_ascii=True)})


def decrypt_display_thinking(value):
    if not value:
        return []
    from app.integrations.mcp_client import decrypt_headers
    return json.loads(decrypt_headers(value)["display_thinking"])
