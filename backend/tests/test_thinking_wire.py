"""通过本地 HTTP/WS 校验 Astra 档位、工具续轮和用量的真实协议。"""

import json
from contextlib import contextmanager
from dataclasses import replace
from threading import Thread
from types import SimpleNamespace

import pytest
from websockets.sync.server import serve

from app.billing.catalog_prices import CHAT
from app.billing.chat_usage import INPUT, OUTPUT, READ, billable_parts
from app.model_catalog.runtime_parameters import effective_parameters
from app.model_catalog.thinking import resolve_thinking, select_thinking
from app.model_runtime import sampling
from app.model_runtime.client import ChatProviderConfig, LLMConfigurationError, OpenAICompatibleChatProvider
from app.model_runtime.responses_socket import ResponsesSocket
from test_conversation_streaming import sse, upstream


MODEL = "gpt-6.3-astra"
EFFORTS = (None, "low", "medium", "high", "xhigh", "max")
MESSAGES = [{"role": "user", "content": "使用天气工具"}]
TOOLS = [{"type": "function", "function": {"name": "weather", "parameters": {"type": "object"}}}]
OPAQUE = "opaque-upstream-state"
RAW = "private-reasoning-not-for-display"
REASONING = {"type": "reasoning", "id": "rs_local", "summary": [], "encrypted_content": OPAQUE}
USAGE = {"input_tokens": 30, "output_tokens": 12, "total_tokens": 42,
         "input_tokens_details": {"cached_tokens": 8}, "output_tokens_details": {"reasoning_tokens": 9}}


def configured(url, protocol, effort, **options):
    mapping = SimpleNamespace(id="local-mapping", chat_protocol=protocol, thinking_config={}, thinking_version=1,
        catalog_model=SimpleNamespace(canonical_model_id=f"openai/{MODEL}", technical_parameters={"supports_tools": True}),
        technical_parameters=options, context_capacity=None, max_output_tokens=4096)
    params = effective_parameters(mapping)
    selection = resolve_thinking(mapping, parameters=params).select(effort)
    return OpenAICompatibleChatProvider(config=ChatProviderConfig(url, "local-token", MODEL, api_protocol=protocol,
        thinking=selection, max_output_tokens=params["max_output_tokens"],
        supports_temperature=params.get("supports_temperature")))


def terminal(*, tool_call=False):
    items = ([{"type": "function_call", "id": "fc_local", "call_id": "call_local", "name": "weather",
               "arguments": '{"city":"上海"}'}] if tool_call else
             [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "晴"}]}])
    return {"type": "response.completed", "response": {"id": "resp_tool" if tool_call else "resp_final",
            "status": "completed", "output": [{**REASONING, "content": [{"type": "reasoning_text", "text": RAW}]}, *items],
            "usage": USAGE}}


def send_json(handler, body):
    handler.send_response(200)
    handler.send_header("Content-Type", "application/json")
    handler.end_headers()
    handler.wfile.write(json.dumps(body).encode())


def assert_usage(usage):
    assert usage.reasoning_tokens == 9
    assert usage.total_tokens == 42
    assert dict(billable_parts(usage.measured(), CHAT)) == {INPUT: 22, READ: 8, OUTPUT: 12}


@pytest.mark.parametrize("effort", EFFORTS)
@pytest.mark.parametrize("protocol", ["chat_completions", "responses"])
def test_astra_http_sends_only_selected_effort_and_keeps_output_limit(protocol, effort):
    captured = []

    def respond(handler, payload):
        captured.append((handler.path, payload))
        if protocol == "responses":
            return send_json(handler, terminal()["response"])
        send_json(handler, {"choices": [{"message": {"content": "晴", "reasoning_content": RAW}}], "usage": {
            "prompt_tokens": 30, "completion_tokens": 12, "total_tokens": 42,
            "prompt_tokens_details": {"cached_tokens": 8}, "completion_tokens_details": {"reasoning_tokens": 9}}})

    with upstream(respond) as url:
        provider = configured(url, protocol, effort)
        assert provider.complete(MESSAGES, temperature=0.5) == "晴"
    ((path, sent),) = captured
    assert sent["model"] == MODEL
    assert not {"temperature", "top_p", "tools", "tool_choice", "max_tokens"}.intersection(sent)
    if protocol == "responses":
        assert path == "/v1/responses"
        assert sent["max_output_tokens"] == 4096
        assert "reasoning_effort" not in sent
        if effort is None:
            assert "reasoning" not in sent
        else:
            assert sent["reasoning"] == {"effort": effort}
    else:
        assert path == "/v1/chat/completions"
        assert sent["max_completion_tokens"] == 4096
        assert "reasoning" not in sent
        if effort is None:
            assert "reasoning_effort" not in sent
        else:
            assert sent["reasoning_effort"] == effort
    assert_usage(provider.last_usage)


@contextmanager
def websocket_server(handle):
    with serve(handle, "127.0.0.1", 0) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.socket.getsockname()[1]}/v1"
        finally:
            server.shutdown()
            thread.join(timeout=5)


@pytest.mark.parametrize("transport,effort,next_effort", [
    ("sse", None, None), ("sse", "xhigh", "xhigh"),
    ("websocket", None, None), ("websocket", "max", "max"), ("websocket", "high", "low")])
def test_astra_responses_tool_continuation_keeps_state_private(transport, effort, next_effort):
    captured = []
    thinking_event = {"type": "response.reasoning_summary_text.delta", "delta": RAW}

    def respond(handler, payload):
        captured.append(payload)
        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream")
        handler.end_headers()
        sse(handler, thinking_event)
        sse(handler, terminal(tool_call=len(captured) == 1))

    def handle(connection):
        for i in range(2):
            captured.append(json.loads(connection.recv(timeout=5)))
            connection.send(json.dumps(thinking_event))
            connection.send(json.dumps(terminal(tool_call=i == 0)))

    with (websocket_server(handle) if transport == "websocket" else upstream(respond)) as url:
        provider = configured(url, "responses", effort)
        if transport == "websocket":
            provider.responses_socket = ResponsesSocket()

        def turn(messages):
            events = sampling.sample(lambda _: list(provider.stream_with_tools(messages, TOOLS)),
                                     lambda: None, lambda _: None, provider=provider)
            assert provider.stream_diagnostic == transport
            assert all(name in {"complete", "delta"} for name, _ in events)
            assert RAW not in repr(events) and OPAQUE not in repr(events)
            assert events[-1][0] == "complete"
            assert_usage(events[-1][1].usage)
            return events[-1][1]

        try:
            first = turn(MESSAGES)
            assert first.content is None
            assert first.tool_calls[0].arguments == {"city": "上海"}
            assert first.protocol_fields["_responses_output"][0] == REASONING
            provider.config = replace(provider.config, thinking=replace(provider.config.thinking, value=next_effort))
            second = turn([*MESSAGES, {"role": "assistant", "content": None, **first.protocol_fields},
                           {"role": "tool", "tool_call_id": first.tool_calls[0].id, "content": "晴"}])
            assert second.content == "晴"
        finally:
            if transport == "websocket":
                provider.responses_socket.close()

    for request, selected in zip(captured, (effort, next_effort), strict=True):
        if transport == "websocket":
            assert request["type"] == "response.create" and "stream" not in request
        else:
            assert request["stream"] is True
        assert request["store"] is False
        assert request["include"] == ["reasoning.encrypted_content"]
        assert request["max_output_tokens"] == 4096 and "temperature" not in request
        assert request["tools"][0]["name"] == "weather" and request["tool_choice"] == "auto"
        assert "reasoning_effort" not in request
        if selected is None:
            assert "reasoning" not in request
        else:
            assert request["reasoning"] == {"effort": selected}
    continuation = captured[1]
    output = {"type": "function_call_output", "call_id": "call_local", "output": "晴"}
    if transport == "websocket" and effort == next_effort:
        assert continuation["previous_response_id"] == "resp_tool" and continuation["input"] == [output]
    else:
        assert "previous_response_id" not in continuation
        assert continuation["input"] == [*captured[0]["input"], *first.protocol_fields["_responses_output"], output]
        assert RAW not in json.dumps(continuation)


@pytest.mark.parametrize("protocol", ["chat_completions", "responses"])
def test_unselected_astra_honors_explicit_tools_disabled(protocol):
    received = []
    with upstream(lambda *_: received.append(True)) as url:
        provider = configured(url, protocol, None, supports_tools=False)
        with pytest.raises(LLMConfigurationError, match="工具"):
            list(provider.stream_with_tools(MESSAGES, TOOLS))
    assert not received


@pytest.mark.parametrize("effort", EFFORTS)
def test_astra_chat_completions_never_sends_tools_even_when_declared_supported(effort):
    received = []
    with upstream(lambda *_: received.append(True)) as url:
        provider = configured(url, "chat_completions", effort, supports_tools=True)
        assert not provider.config.thinking.supports_tools
        with pytest.raises(LLMConfigurationError, match="工具"):
            provider.complete_with_tools(MESSAGES, TOOLS)
        with pytest.raises(LLMConfigurationError, match="工具"):
            list(provider.stream_with_tools(MESSAGES, TOOLS))
    assert not received


def test_unrelated_chat_configuration_keeps_temperature_and_output_limit():
    provider = OpenAICompatibleChatProvider(config=ChatProviderConfig("https://example.test/v1", "local-token", "other",
        max_output_tokens=4096))
    sent = provider._payload(MESSAGES, temperature=0.5)
    assert sent["temperature"] == 0.5 and sent["max_tokens"] == 4096
    assert "reasoning_effort" not in sent and "max_completion_tokens" not in sent


@pytest.mark.parametrize("protocol,kind,value,expected", [
    ("anthropic", "budget", 1536, {"type": "enabled", "budget_tokens": 1536}),
    ("gemini", "effort", "high", {"includeThoughts": True, "thinkingLevel": "HIGH"}),
])
def test_native_manual_selection_omits_default_and_preserves_explicit_value(protocol, kind, value, expected):
    captured = []

    def respond(handler, payload):
        captured.append(payload)
        if protocol == "anthropic":
            return send_json(handler, {"content": [{"type": "text", "text": "晴"}], "stop_reason": "end_turn"})
        send_json(handler, {"candidates": [{"content": {"parts": [{"text": "晴"}]}, "finishReason": "STOP"}]})

    manual = {"adapter": protocol, "kind": kind, "options": [{"id": "custom", "label": "指定", "value": value}]}
    with upstream(respond) as url:
        for choice in (None, "custom"):
            provider = OpenAICompatibleChatProvider(config=ChatProviderConfig(url, "local-token", "local-model",
                api_protocol=protocol, max_output_tokens=4096, thinking=select_thinking(manual, 1, choice)))
            assert provider.complete(MESSAGES, temperature=0.5) == "晴"
    default, selected = captured
    if protocol == "anthropic":
        assert "thinking" not in default and selected["thinking"] == expected
        assert default["temperature"] == 0.5 and "temperature" not in selected
        assert default["max_tokens"] == selected["max_tokens"] == 4096
    else:
        assert "thinkingConfig" not in default["generationConfig"]
        assert selected["generationConfig"]["thinkingConfig"] == expected
        assert default["generationConfig"]["maxOutputTokens"] == selected["generationConfig"]["maxOutputTokens"] == 4096
