"""核对各协议真实出站 JSON、附件字节和输入计量。"""

import base64
import json
from threading import Thread

import pytest
from websockets.sync.server import serve

from app.billing.catalog_prices import CHAT
from app.billing.chat_usage import INPUT, OUTPUT, READ, billable_parts, context_input_tokens
from app.model_runtime import native, responses
from app.model_runtime.client import ChatProviderConfig, LLMConfigurationError, LLMNotExecutedError, OpenAICompatibleChatProvider
from app.model_runtime.media import PROTOCOL_INPUT_MODALITIES
from app.model_runtime.responses_socket import ResponsesSocket
from test_chat_attachments import PNG
from test_conversation_streaming import upstream


PDF = b"%PDF-1.7\n%%EOF\n"
AUDIO = b"RIFF\x04\x00\x00\x00WAVE"


def encoded(value):
    return base64.b64encode(value).decode("ascii")


def media_messages(*, audio=True):
    parts = [{"type": "text", "text": "请比较附件"},
             {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{encoded(PNG)}", "detail": "auto"}},
             {"type": "input_file", "filename": "报告.pdf", "file_data": f"data:application/pdf;base64,{encoded(PDF)}"}]
    if audio:
        parts.append({"type": "input_audio", "input_audio": {"format": "wav", "data": encoded(AUDIO)}})
    return [{"role": "system", "content": "rules"}, {"role": "user", "content": parts},
            {"role": "assistant", "content": "earlier answer"}, {"role": "user", "content": "follow up"}]


def configured(url, protocol, *, modalities=None):
    return OpenAICompatibleChatProvider(config=ChatProviderConfig(url, "test-local", "media-model",
        api_protocol=protocol, input_modalities=tuple(sorted(modalities or PROTOCOL_INPUT_MODALITIES[protocol]))))


def response_body(protocol):
    if protocol == "responses":
        return {"id": "resp-local", "status": "completed", "output": [
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "answer"}]}],
            "usage": {"input_tokens": 100, "output_tokens": 5, "total_tokens": 105,
                      "input_tokens_details": {"cached_tokens": 10, "audio_tokens": 20}}}
    if protocol == "chat_completions":
        return {"choices": [{"message": {"content": "answer"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 5, "total_tokens": 105,
                          "prompt_tokens_details": {"cached_tokens": 10, "audio_tokens": 20}}}
    if protocol == "anthropic":
        return {"content": [{"type": "text", "text": "answer"}], "stop_reason": "end_turn",
                "usage": {"input_tokens": 90, "cache_read_input_tokens": 10, "output_tokens": 5}}
    return {"candidates": [{"content": {"parts": [{"text": "answer"}]}, "finishReason": "STOP"}],
            "usageMetadata": {"promptTokenCount": 100, "cachedContentTokenCount": 10, "candidatesTokenCount": 5,
                              "totalTokenCount": 105, "promptTokensDetails": [
                                  {"modality": "AUDIO", "tokenCount": 20}, {"modality": "TEXT", "tokenCount": 80}],
                              "cacheTokensDetails": [{"modality": "AUDIO", "tokenCount": 10}]}}


def assert_usage(parsed):
    measured = parsed.measured()
    assert context_input_tokens(measured) == 100
    assert dict(billable_parts(measured, CHAT)) == {INPUT: 90, READ: 10, OUTPUT: 5}


def assert_responses_parts(parts):
    assert parts == [{"type": "input_text", "text": "请比较附件"},
                     {"type": "input_image", "image_url": f"data:image/png;base64,{encoded(PNG)}", "detail": "auto"},
                     {"type": "input_file", "filename": "报告.pdf", "file_data": f"data:application/pdf;base64,{encoded(PDF)}"},
                     {"type": "input_audio", "audio_url": f"data:audio/wav;base64,{encoded(AUDIO)}"}]


@pytest.mark.parametrize("protocol,path", [("chat_completions", "/v1/chat/completions"),
    ("responses", "/v1/responses"), ("anthropic", "/v1/messages"), ("gemini", "/v1/models/media-model:generateContent")])
def test_http_wire_transmits_original_media_with_history(protocol, path):
    captured = []

    def respond(handler, payload):
        captured.append((handler.path, payload))
        handler.send_response(200)
        handler.send_header("Content-Type", "application/json")
        handler.end_headers()
        handler.wfile.write(json.dumps(response_body(protocol)).encode())

    original = media_messages(audio=protocol != "anthropic")
    with upstream(respond) as url:
        provider = configured(url, protocol)
        assert provider.complete(original) == "answer"
    assert [r[0] for r in captured] == [path]
    sent = captured[0][1]
    if protocol == "chat_completions":
        parts = sent["messages"][1]["content"]
        assert parts == [*original[1]["content"][:2],
                         {"type": "file", "file": {"filename": "报告.pdf", "file_data": f"data:application/pdf;base64,{encoded(PDF)}"}},
                         original[1]["content"][3]]
        assert sent["messages"][-2]["content"] == "earlier answer"
    elif protocol == "responses":
        assert_responses_parts(sent["input"][1]["content"])
        assert sent["input"][-2]["content"] == "earlier answer"
    elif protocol == "anthropic":
        parts = sent["messages"][0]["content"]
        assert parts == [{"type": "text", "text": "请比较附件"},
                         {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": encoded(PNG)}},
                         {"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": encoded(PDF)}}]
        assert sent["messages"][-2]["content"] == [{"type": "text", "text": "earlier answer"}]
    else:
        parts = sent["contents"][0]["parts"]
        assert parts == [{"text": "请比较附件"}, *[{"inlineData": {"mimeType": mime, "data": encoded(value)}}
                         for mime, value in (("image/png", PNG), ("application/pdf", PDF), ("audio/wav", AUDIO))]]
        assert sent["contents"][-2]["parts"] == [{"text": "earlier answer"}]
    assert [part["type"] for part in original[1]["content"]][:3] == ["text", "image_url", "input_file"]
    assert_usage(provider.last_usage)


def test_responses_websocket_creates_with_same_media_then_reuses_prefix():
    captured = []
    completed = response_body("responses")
    event = {"type": "response.completed", "response": completed}

    def handle(connection):
        for _ in range(2):
            captured.append(json.loads(connection.recv(timeout=5)))
            connection.send(json.dumps(event))

    with serve(handle, "127.0.0.1", 0) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        socket = ResponsesSocket()
        try:
            url = f"http://127.0.0.1:{server.socket.getsockname()[1]}/v1"
            provider = configured(url, "responses")
            first = responses.payload(provider.config, media_messages(), stream=True)
            assert list(socket.events(url + "/responses", provider.api_key, first)) == [event]
            socket.record_response(first, completed["id"], completed["output"])
            extra = responses.payload(provider.config, media_messages()[:2])["input"][-1]
            second = {**first, "input": [*first["input"], *completed["output"], extra]}
            assert list(socket.events(url + "/responses", provider.api_key, second)) == [event]
        finally:
            socket.close()
            server.shutdown()
            thread.join(timeout=5)
    assert captured[0]["type"] == captured[1]["type"] == "response.create"
    assert "stream" not in captured[0]
    assert_responses_parts(captured[0]["input"][1]["content"])
    assert captured[1]["previous_response_id"] == "resp-local"
    assert_responses_parts(captured[1]["input"][0]["content"])
    assert_usage(responses.usage(completed["usage"]))


@pytest.mark.parametrize("protocol,part", [
    ("anthropic", {"type": "input_audio", "input_audio": {"format": "wav", "data": encoded(AUDIO)}}),
    ("responses", {"type": "input_file", "filename": "sample.pdf", "file_data": "https://example.test/sample.pdf"}),
    ("gemini", {"type": "input_audio", "input_audio": {"format": "ogg", "data": encoded(AUDIO)}}),
    ("chat_completions", {"type": "input_video", "data": "not-supported"}),
])
def test_unsupported_or_malformed_media_never_reaches_upstream(protocol, part):
    received = []
    with upstream(lambda *_: received.append(True)) as url:
        provider = configured(url, protocol)
        with pytest.raises((LLMNotExecutedError, LLMConfigurationError)):
            provider.complete([{"role": "user", "content": [part]}])
    assert not received


def test_endpoint_support_does_not_allow_media_the_model_excludes():
    received = []
    audio = media_messages()[1]["content"][-1]
    with upstream(lambda *_: received.append(True)) as url:
        provider = configured(url, "responses", modalities=("text", "image", "pdf"))
        with pytest.raises((LLMNotExecutedError, LLMConfigurationError), match="音频"):
            provider.complete([{"role": "user", "content": [audio]}])
    assert not received


def test_mp3_formats_are_protocol_specific():
    part = {"type": "input_audio", "input_audio": {"format": "mp3", "data": encoded(b"ID3")}}
    messages = [{"role": "user", "content": [part]}]
    provider = configured("https://example.test/v1", "gemini")
    assert native.request(provider, messages)[2]["contents"][0]["parts"] == [
        {"inlineData": {"mimeType": "audio/mp3", "data": encoded(b"ID3")}}]
    provider = configured("https://example.test/v1", "responses")
    assert responses.payload(provider.config, messages)["input"][0]["content"] == [
        {"type": "input_audio", "audio_url": f"data:audio/mpeg;base64,{encoded(b'ID3')}"}]


def test_gemini_combined_inline_limit_is_checked_before_sending(monkeypatch):
    # 使用较小的试验阈值，仍对完整请求（历史、UTF-8 文本及附件）计数。
    messages = media_messages()
    provider = configured("https://example.test/v1", "gemini")
    _, _, body = native.request(provider, messages)
    size = len(json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode())
    monkeypatch.setattr(native, "GEMINI_INLINE_MAX_BYTES", size)
    assert native.request(provider, messages)[2] == body
    monkeypatch.setattr(native, "GEMINI_INLINE_MAX_BYTES", size - 1)
    with pytest.raises(LLMNotExecutedError, match="20 MB"):
        native.request(provider, messages)
