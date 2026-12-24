import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
from uuid import uuid4

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.infra import upstream_retries
from app.infra.db import Base
from app.model_catalog import providers, routing
from app.model_runtime import sampling
from app.model_runtime.responses_socket import ResponsesSocket
from app.model_runtime.client import ChatProviderConfig, LLMNotExecutedError, LLMProviderError, OpenAICompatibleChatProvider
from app.models import CatalogModel, ModelBillingSettings, ModelConnection, SiteModelProvider, User, UserModelPolicy


def rate(amount):
    return {"unit": "tokens", "unit_size": 1000, "credits_per_unit": str(amount), "enabled": True}


@pytest.fixture
def catalog(monkeypatch):
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    monkeypatch.setattr(providers, "_decrypt_api_key", lambda encrypted: encrypted)
    with Session(engine) as db:
        owner = User(name="Testing", email="route@example.test")
        model = CatalogModel(name="Standard", capabilities=["chat"], prices={k: rate(2) for k in routing.CHAT_PRICES})
        db.add_all([owner, model]); db.flush()

        def add(alias, priority, cost, *, enabled=True, capabilities=None, connection_enabled=True):
            connection = ModelConnection(name=alias, base_url=f"https://{alias}.example.test/v1",
                encrypted_api_key="private-key", enabled=connection_enabled, default_multiplier=cost)
            db.add(connection); db.flush()
            mapping = SiteModelProvider(connection_id=connection.id, model_id=model.id, key=alias,
                model=f"vendor-{alias}", name=f"supplier-{alias}", enabled=enabled, priority=priority,
                capabilities=capabilities)
            db.add(mapping); db.flush()
            return mapping

        primary = add("primary", 200, 8)
        cheap = add("cheap", 150, 1)
        expensive = add("expensive", 150, 4)
        add("disabled", 700, 0, enabled=False)
        add("connection-disabled", 700, 0, connection_enabled=False)
        add("incompatible", 700, 0, capabilities=["image_edit"])
        db.add(ModelBillingSettings(id=1, default_provider_id=primary.id, shared_pricing_enabled=True))
        db.commit()
        yield db, owner, model, primary, cheap, expensive
    engine.dispose()


def test_routes_priority_then_cost_scope_and_public_sale_only(catalog):
    db, owner, model, primary, cheap, expensive = catalog
    kwargs = {"account_id": owner.id, "model_id": model.id, "capability": "chat"}
    quotes = routing.resolve_candidates(db, **kwargs)
    assert [q.mapping_id for q in quotes] == [primary.id, cheap.id, expensive.id]
    assert len({q.sale_signature for q in quotes}) == 1
    assert len({q.estimated_cost for q in quotes}) == 3
    assert "private-key" not in repr(quotes)
    public = routing.public_models(db, owner.id)
    assert public["default_model_id"] == str(model.id)
    assert public["models"][0]["prices"]["chat"]["input_tokens"]["credits_per_unit"] == "2"
    assert all(value not in str(public) for value in (str(primary.id), "supplier-", "vendor-", "private-key", "cost", "multiplier"))
    assert [q.mapping_id for q in routing.resolve_candidates(db, **kwargs, preferred_mapping_id=cheap.id)] == [cheap.id]
    with pytest.raises(HTTPException) as unavailable:
        routing.resolve_candidates(db, **kwargs, preferred_mapping_id=cheap.id, mapping_scope={primary.id})
    assert unavailable.value.status_code == 503
    db.add(UserModelPolicy(user_id=owner.id, available_models=[str(primary.id)], default_model=str(primary.id)))
    db.commit()
    assert routing.public_models(db, owner.id)["default_model_id"] == str(model.id)


def test_legacy_price_difference_is_not_a_fallback(catalog):
    db, owner, model, primary, cheap, expensive = catalog
    cheap.legacy_prices = {key: rate(3) for key in routing.CHAT_PRICES}
    db.commit()
    kwargs = {"account_id": owner.id, "model_id": model.id, "capability": "chat"}
    quotes = routing.resolve_candidates(db, **kwargs)
    assert [q.mapping_id for q in quotes] == [primary.id, expensive.id]
    with pytest.raises(HTTPException) as mismatch:
        routing.resolve_candidates(db, **kwargs, preferred_mapping_id=cheap.id, pricing_signature=quotes[0].sale_signature)
    assert mismatch.value.status_code == 409


def test_existing_active_legacy_quote_is_preserved_before_priority(catalog):
    from app.models import LLMProviderConfig
    db, owner, model, primary, cheap, expensive = catalog
    cheap.legacy_prices = {key: rate(3) for key in routing.CHAT_PRICES}
    db.add(LLMProviderConfig(account_id=owner.id, site_provider_id=cheap.id, key="legacy", name="Legacy",
        base_url="", model="legacy", encrypted_api_key="", active=True))
    db.commit()
    quotes = routing.resolve_candidates(db, account_id=owner.id, model_id=model.id, capability="chat")
    assert [quote.mapping_id for quote in quotes] == [cheap.id]


def test_unpublished_binding_does_not_route_and_unpublished_backup_is_skipped(catalog):
    from app.models import LLMProviderConfig

    db, owner, model, primary, cheap, expensive = catalog
    db.add(UserModelPolicy(user_id=owner.id, available_models=[]))
    db.add(LLMProviderConfig(account_id=owner.id, site_provider_id=primary.id, key="legacy", name="Legacy",
        base_url="", model="legacy", encrypted_api_key="", active=True))
    db.commit()
    config = providers.request_chat_config(db, owner.id, model.id, bind=False)
    client = OpenAICompatibleChatProvider(config=config)
    client.load_route = lambda config: providers.load_chat_key(db, config)
    attempted = []

    def invoke():
        attempted.append(client.config.site_provider_id)
        if client.config.site_provider_id == str(primary.id):
            cheap.published = False
            db.commit()
            raise LLMNotExecutedError("未发送")
        return "完成"

    assert client.invoke_routed(invoke, [{"role": "user", "content": "测试"}]) == "完成"
    assert attempted == [str(primary.id), str(expensive.id)]
    primary.published = False
    db.commit()
    args = {"model_id": model.id, "account_id": owner.id, "capability": "chat"}
    assert [quote.mapping_id for quote in routing.resolve_candidates(db, **args)] == [expensive.id]
    assert routing.resolve_candidates(db, **args, platform=True)[0].mapping_id == primary.id
    with pytest.raises(HTTPException) as denial:
        routing.resolve_candidates(db, **args, preferred_mapping_id=primary.id)
    assert denial.value.status_code == 503


def test_platform_without_explicit_standard_never_chooses_by_supplier(catalog):
    db, owner, model, primary, cheap, expensive = catalog
    with pytest.raises(HTTPException) as missing:
        routing.resolve_candidates(db, account_id=owner.id, capability="chat", platform=True)
    assert missing.value.status_code == 404
    assert routing.resolve_candidates(db, account_id=owner.id, model_id=model.id,
        capability="chat", platform=True)[0].mapping_id == primary.id


def provider(prefix="request"):
    backup = ChatProviderConfig(f"https://{prefix}-backup.example.test", "backup-secret", "backup", catalog_model_id=prefix)
    primary = replace(backup, base_url=f"https://{prefix}-primary.example.test", model="primary", fallback_configs=(backup,))
    result = OpenAICompatibleChatProvider(config=primary)
    result.load_route = lambda config: config
    return result


def test_request_output_is_dynamic_and_capacity_bound_without_mutating_snapshot():
    from app.agent.conversation_context import estimate_request

    client = provider()
    primary = replace(client.config, context_capacity=4096, max_output_tokens=4096, max_input_tokens=1800,
                      fallback_configs=(), supports_temperature=False)
    client.config = primary
    messages = [{"role": "user", "content": "input " * 100}]
    measured = estimate_request(primary, messages)
    wire = client.invoke_routed(lambda: client._payload(messages), messages)
    assert wire["max_tokens"] == 4096 - measured
    assert "temperature" not in wire
    assert client.config.max_output_tokens == 4096


@pytest.mark.parametrize("body,expected", [("small request", "backup"), ("more text " * 110, "last")])
def test_smaller_backup_is_selected_only_if_it_fits_actual_input_and_frozen_output(body, expected):
    client = provider()
    first, backup = client.config, client.config.fallback_configs[0]
    last = replace(backup, model="last", context_capacity=3200, max_output_tokens=400, max_input_tokens=1800)
    incompatible = replace(backup, model="limited-output", context_capacity=3200, max_output_tokens=199)
    other_model = replace(last, model="different-standard", catalog_model_id="other")
    backup = replace(backup, context_capacity=550, max_input_tokens=300, max_output_tokens=600)
    client.config = replace(first, context_capacity=2400, max_output_tokens=200, max_input_tokens=1100,
                            fallback_configs=(incompatible, other_model, backup, last))
    seen = []
    messages = [{"role": "user", "content": body}]

    def invoke():
        seen.append((client.model, client._payload(messages)["max_tokens"]))
        if client.model == "primary":
            raise LLMNotExecutedError("未发送")
        return client.model

    assert client.invoke_routed(invoke, messages) == expected
    assert seen == [("primary", 200), (expected, 200)]
    assert client.config.max_output_tokens == 200 and client.config.max_input_tokens <= 1100


def test_oversize_primary_input_does_not_send_or_try_larger_backup():
    from app.model_runtime.client import LLMContextCapacityError

    client = provider()
    first, backup = client.config, client.config.fallback_configs[0]
    client.config = replace(first, max_input_tokens=100,
                            fallback_configs=(replace(backup, max_input_tokens=10000),))
    with pytest.raises(LLMContextCapacityError):
        client.invoke_routed(lambda: pytest.fail("超出准入预算仍调用线路"),
                             [{"role": "user", "content": "越界 " * 100}])


def test_request_local_failover_uses_backup_and_never_switches_after_tool():
    def run(prefix):
        client = provider(prefix)
        attempted = []

        def first():
            attempted.append(client.base_url)
            if client.model == "primary":
                raise LLMNotExecutedError("未发送")
            return "tool-result"

        assert client.invoke_routed(first, [{"role": "user", "content": "调用工具"}]) == "tool-result"

        def lost_after_tool():
            attempted.append(client.base_url)
            raise LLMNotExecutedError("未发送")

        with pytest.raises(LLMNotExecutedError):
            client.invoke_routed(lost_after_tool, [{"role": "tool", "tool_call_id": "used", "content": "done"}])
        return [httpx.URL(url).host for url in attempted]

    with ThreadPoolExecutor(max_workers=2) as pool:
        for prefix, hosts in zip(("one", "two"), pool.map(run, ("one", "two"))):
            assert hosts == [f"{prefix}-primary.example.test", *([f"{prefix}-backup.example.test"] * 2)]


@pytest.mark.parametrize("error", [401, 403, 429, 503, httpx.ReadTimeout, httpx.ConnectError])
def test_sync_http_unknown_not_replayed_but_unopened_connection_switches(monkeypatch, error):
    client = provider()
    attempts = []

    def post(url, **_):
        attempts.append(httpx.URL(url).host)
        if client.model == "primary":
            if isinstance(error, int):
                return httpx.Response(error)
            raise error("transport")
        return httpx.Response(200)

    monkeypatch.setattr(httpx, "post", post)
    invoke = lambda: upstream_retries.model_post(client, client.base_url)
    if error is httpx.ConnectError or error in (401, 429):
        assert client.invoke_routed(invoke, []).status_code == 200
        assert attempts == ["request-primary.example.test", "request-backup.example.test"]
    else:
        with pytest.raises(LLMProviderError):
            client.invoke_routed(invoke, [])
        assert attempts == ["request-primary.example.test"]


@pytest.mark.parametrize("failure", ["503", "429", "connect", "read"])
def test_single_catalog_route_recovers_after_503(monkeypatch, failure):
    client = provider()
    client.config = replace(client.config, fallback_configs=())
    attempts, waits = [], []

    def reply(request):
        attempts.append(request.url.host)
        if len(attempts) == 1:
            if failure == "connect":
                raise httpx.ConnectTimeout("timeout")
            if failure == "read":
                raise httpx.ReadError("reset")
            return httpx.Response(int(failure))
        return httpx.Response(200, headers={"Content-Type": "text/event-stream"},
            content=b'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n')

    async_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: async_client(transport=httpx.MockTransport(reply), **kw))
    result = sampling.sample(lambda _: client.invoke_routed(lambda: list(client.stream_with_tools([], [])), []),
        lambda: None, lambda _: None, provider=client, wait_for=lambda delay, _: waits.append(delay))
    assert result[-1][1].content == "ok"
    assert attempts == ["request-primary.example.test"] * 2
    assert waits == [1]


def test_async_503_once_and_interactive_partial_stream_exhausts_on_same_route(monkeypatch):
    client = provider()
    attempts = []

    def fail(request):
        attempts.append(request.url.host)
        return httpx.Response(503)

    async def perform():
        async with httpx.AsyncClient(transport=httpx.MockTransport(fail)) as transport:
            with pytest.raises(LLMProviderError):
                async with upstream_retries.model_astream(client, transport, "POST", client.base_url):
                    pytest.fail("不能接收 503")

    asyncio.run(perform())
    assert attempts == ["request-primary.example.test"]

    class Partial(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n'
            raise httpx.ReadError("connection lost after a delta")

    def stream(request):
        attempts.append(request.url.host)
        return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, stream=Partial())

    async_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: async_client(transport=httpx.MockTransport(stream), **kw))
    emitted = []

    def invoke():
        for kind, value in client.stream_with_tools([{"role": "user", "content": "test"}], []):
            if kind == "delta":
                emitted.append(value["text"])

    with pytest.raises(LLMProviderError):
        sampling.sample(lambda _: client.invoke_routed(invoke, []), lambda: None, lambda _: None,
                        provider=client, wait_for=lambda *_: None)
    assert emitted == ["partial"] * 6
    assert attempts == ["request-primary.example.test"] * 7
    assert client.thinking_diagnostic()["upstream"]["exit_reason"] == "exhausted"


@pytest.mark.parametrize("mode", ["post", "stream", "async_stream", "interactive_stream"])
@pytest.mark.parametrize("status", [403, 429])
def test_real_http_policy_refusal_never_calls_backup(mode, status):
    from test_conversation_streaming import upstream
    attempts = []

    def respond(handler, payload):
        attempts.append(payload["model"])
        handler.send_response(status if payload["model"] == "primary" else 200)
        handler.send_header("Content-Type", "application/json")
        handler.end_headers()
        handler.wfile.write(b'{"error":{"code":"policy_denied"}}')

    with upstream(respond) as url:
        client = provider()
        backup = replace(client.config.fallback_configs[0], base_url=url)
        client.config = replace(client.config, base_url=url, fallback_configs=(backup,))

        def invoke():
            kwargs = {"json": {"model": client.model}}
            if mode == "post":
                return upstream_retries.model_post(client, url, **kwargs).status_code
            if mode == "async_stream":
                async def request():
                    async with httpx.AsyncClient() as transport:
                        async with upstream_retries.model_astream(client, transport, "POST", url, **kwargs) as response:
                            return response.status_code
                return asyncio.run(request())
            transport = sampling.model_stream if mode == "interactive_stream" else upstream_retries.model_stream
            with transport(client, "POST", url, **kwargs) as response:
                return response.status_code

        def run():
            return sampling.sample(lambda _: client.invoke_routed(invoke, []),
                lambda: None, lambda _: None, provider=client)

        if status == 403:
            with pytest.raises(LLMProviderError) as failure:
                run()
            assert not isinstance(failure.value, LLMNotExecutedError)
            assert attempts == ["primary"]
        else:
            assert run() == 200
            assert attempts == ["primary", "backup"]


@pytest.mark.parametrize("status", [401, 403, 429])
@pytest.mark.parametrize("routed", [False, True])
def test_real_websocket_handshake_refusal_controls_backup(status, routed):
    import json
    from threading import Thread
    from websockets.sync.server import serve
    attempts = []

    def handshake(connection, request):
        attempts.append(request.path)
        if request.path == "/primary":
            return connection.respond(status, "拒绝")

    def handle(connection):
        connection.recv()
        connection.send(json.dumps({"type": "response.completed"}))

    with serve(handle, "127.0.0.1", 0, process_request=handshake) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.socket.getsockname()[1]}"
        client = provider()
        backup = replace(client.config.fallback_configs[0], base_url=base + "/backup")
        client.config = replace(client.config, base_url=base + "/primary", fallback_configs=(backup,))

        def invoke():
            client.responses_socket = ResponsesSocket()
            try:
                return list(client.responses_socket.events(client.base_url, client.api_key,
                    {"input": [], "model": client.model}, routed=routed))
            finally:
                client.responses_socket.close()

        try:
            if status == 403 or not routed:
                with pytest.raises(LLMProviderError) as failure:
                    if routed:
                        sampling.sample(lambda _: client.invoke_routed(invoke, []),
                            lambda: None, lambda _: None, provider=client)
                    else:
                        invoke()
                assert not isinstance(failure.value, LLMNotExecutedError)
                assert attempts == ["/primary"]
            else:
                result = sampling.sample(lambda _: client.invoke_routed(invoke, []),
                                         lambda: None, lambda _: None, provider=client)
                assert result == [{"type": "response.completed"}]
                assert attempts == ["/primary", "/backup"]
        finally:
            server.shutdown()
            thread.join(timeout=5)


@pytest.mark.parametrize("failure", ["policy", "connection_closed"])
def test_real_websocket_after_send_retries_only_transient_on_same_route(failure, monkeypatch):
    monkeypatch.setattr(sampling, "wait", lambda *_: None)
    import json
    from threading import Thread
    from websockets.sync.server import serve
    attempts = []

    def handle(connection):
        attempts.append(json.loads(connection.recv())["model"])
        if failure == "policy":
            connection.send(json.dumps({"type": "error", "error": {"code": "permission_denied"}}))
        else:
            connection.close(code=1009)

    with serve(handle, "127.0.0.1", 0) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.socket.getsockname()[1]}"
        client = provider()
        backup = replace(client.config.fallback_configs[0], base_url=base)
        client.config = replace(client.config, base_url=base, fallback_configs=(backup,))

        def invoke():
            client.responses_socket = ResponsesSocket()
            try:
                for event in client.responses_socket.events(base, client.api_key,
                        {"input": [], "model": client.model}, routed=True):
                    raise sampling.upstream_error(event["error"])
            finally:
                client.responses_socket.close()

        try:
            with pytest.raises(LLMProviderError):
                sampling.sample(lambda _: client.invoke_routed(invoke, []),
                    lambda: None, lambda _: None, provider=client)
            assert attempts == ["primary"] * (1 if failure == "policy" else 6)
        finally:
            server.shutdown()
            thread.join(timeout=5)
