"""按标准模型约束与线路实际能力解析运行参数。"""

LIMITS = ("context_window", "max_input_tokens", "max_output_tokens")
MODALITIES = ("input_modalities", "output_modalities")
FLAGS = ("supports_tools", "supports_reasoning", "supports_structured_output", "supports_temperature",
         "supports_attachments")
# Astra 的原生音频仅由 Responses 接口公开支持：
# https://developers.openai.com/api/docs/guides/audio-understanding
ASTRA_CC = ("openai/gpt-6.3-astra", "chat_completions")
PROTOCOL_MODEL_LIMITS = {ASTRA_CC: frozenset({"audio"})}


def effective_parameters(mapping):
    """线路可收紧，但不可扩大标准模型声明的边界。"""
    standard = mapping.catalog_model.technical_parameters or {}
    line = dict(mapping.technical_parameters or {})
    for key, value in (("context_window", mapping.context_capacity), ("max_output_tokens", mapping.max_output_tokens)):
        if line.get(key) is None and value is not None:
            line[key] = value
    result = {}
    for keys, resolve in (
        (LIMITS, min), (MODALITIES, lambda values: sorted(set.intersection(*(set(value) for value in values)))),
        (FLAGS, all),
    ):
        for key in keys:
            values = [value for value in (standard.get(key), line.get(key)) if value is not None]
            if values:
                result[key] = resolve(values)
    # Astra 的工具调用走 Responses；该型号的 Chat Completions 请求不发送采样参数。
    # https://developers.openai.com/api/docs/guides/deployment-checklist
    if (mapping.catalog_model.canonical_model_id, mapping.chat_protocol) == ASTRA_CC:
        result.update(supports_tools=False, supports_temperature=False)
    return result


def accepts_text(parameters):
    """当前聊天请求和响应都需要文本。"""
    return all(key not in parameters or "text" in parameters[key] for key in MODALITIES)


def effective_chat_parameters(mapping):
    """按声明、线路限制和实际聊天协议解析；旧图像开关只补齐未知声明。"""
    from app.model_runtime.media import PROTOCOL_INPUT_MODALITIES

    result = effective_parameters(mapping)
    modalities = result.get("input_modalities")
    if modalities is None:
        modalities = ("text", "image") if mapping.supports_images else ("text",)
    supported = PROTOCOL_INPUT_MODALITIES.get(mapping.chat_protocol, ())
    excluded = PROTOCOL_MODEL_LIMITS.get((mapping.catalog_model.canonical_model_id, mapping.chat_protocol), ())
    result["input_modalities"] = sorted(value for value in modalities if value in supported and value not in excluded
                                       and (value == "text" or result.get("supports_attachments") is not False))
    return result
