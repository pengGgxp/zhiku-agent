"""按标准模型约束与线路实际能力解析运行参数。"""

from dataclasses import replace

LIMITS = ("context_window", "max_input_tokens", "max_output_tokens")
MODALITIES = ("input_modalities", "output_modalities")
FLAGS = ("supports_tools", "supports_reasoning", "supports_structured_output", "supports_temperature",
         "supports_attachments")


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
    return result


def effective_thinking(thinking, parameters):
    """技术能力限制不能通过线路思考适配器绕过。"""
    if parameters.get("supports_reasoning") is False:
        if thinking.adapter != "none":
            raise ValueError("标准模型或线路不支持思考；请移除思考适配器")
        thinking = replace(thinking, kind="unsupported")
    return replace(thinking, supports_tools=thinking.supports_tools and parameters.get("supports_tools") is not False)


def accepts_text(parameters):
    """当前聊天请求和响应都需要文本。"""
    return all(key not in parameters or "text" in parameters[key] for key in MODALITIES)


def supports_images(mapping, parameters):
    return bool(mapping.supports_images and ("input_modalities" not in parameters or "image" in parameters["input_modalities"]))
