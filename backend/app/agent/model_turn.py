"""将模型响应整理为下一轮上下文消息和本轮用量记录。"""
from ..model_runtime.client import LLMProviderError, estimate_tokens
from app.integrations.mcp_connection_tool import clean_model_call, clean_protocol_fields


def prepare_model_turn(response, messages, provider, meter):
    calls = [clean_model_call(call) for call in response.tool_calls]
    if response.usage is not None:
        prompt_tokens = response.usage.prompt_tokens
        completion_tokens = response.usage.completion_tokens
        source = response.usage.source
    else:
        prompt_tokens = estimate_tokens(messages)
        completion_tokens = estimate_tokens([{
            "role": "assistant",
            "content": response.content or "",
            "tool_calls": [call.arguments for call in calls],
        }])
        source = "estimate"
    provider_status = getattr(provider, "status", None)
    usage = {
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "total_tokens": (prompt_tokens or 0) + (completion_tokens or 0),
        "source": source,
        "provider_id": getattr(provider_status, "provider_id", None),
        "provider_key": getattr(provider_status, "provider_key", None),
        **({"billing_snapshot_id": meter.last_snapshot_id}
           if getattr(meter, "last_snapshot_id", None) else {}),
    }
    if not calls and not response.content:
        raise LLMProviderError("Agent 未返回回答或工具调用，请重试")
    assistant_message = {
        "role": "assistant",
        "content": response.content,
    }
    if calls:
        assistant_message["tool_calls"] = [
            {"id": call.id, "type": "function", "function": {
                "name": call.name,
                "arguments": call.serialized_arguments(),
            }}
            for call in calls
        ]
    if response.protocol_fields:
        assistant_message.update(clean_protocol_fields(response.protocol_fields, calls))
    return calls, assistant_message, usage
