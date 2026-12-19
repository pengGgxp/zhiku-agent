from datetime import datetime, timezone
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from app.agent.context_windows import WindowStore, encrypt_items, make_item
from app.conversations import jobs
from app.model_catalog import routing
from app.models import ConversationExecution, CreditLedgerEntry, MCPServer, ModelBillingSettings, ModelConnection, SiteModelProvider
from auth_helpers import model_id
from test_agent_media import blank_pdf
from test_chat_attachments import objects, upload
from test_conversations import client
from test_extensions import access_for
from test_model_routing import rate


@pytest.fixture
def astra(client, monkeypatch):
    http, db, _ = client
    primary = db.scalar(select(SiteModelProvider).where(SiteModelProvider.model_id == UUID(model_id(http))))
    primary.catalog_model.canonical_model_id = "openai/gpt-6.3-astra"
    primary.catalog_model.technical_parameters = {"input_modalities": ["text", "pdf"]}
    primary.technical_parameters = {"input_modalities": ["text", "pdf"]}
    primary.priority = 500
    primary.model = "astra-cc"
    db.add(ModelBillingSettings(id=1, default_provider_id=primary.id, shared_pricing_enabled=True, enabled=True))
    db.commit()
    monkeypatch.setattr(jobs, "dispatch", lambda _request: None)
    return http, db, primary


def add_responses(db, primary, *, alias="astra-responses", pdf=False, expensive=False):
    connection = ModelConnection(name=alias, base_url="https://loopback.test/v1", encrypted_api_key="test-only")
    db.add(connection)
    db.flush()
    line = SiteModelProvider(connection_id=connection.id, model_id=primary.model_id, key=alias, name=alias,
        model=alias, enabled=True, priority=200, chat_protocol="responses",
        technical_parameters={"input_modalities": ["text", "pdf"] if pdf else ["text"]})
    if expensive:
        line.legacy_prices = {key: rate(8) for key in routing.CHAT_PRICES}
    db.add(line)
    db.commit()
    return line


def create(http):
    result = http.post("/conversations", json={"skill_ids": [], "mcp_server_ids": []})
    assert result.status_code == 201, result.text
    return result.json()["id"]


def send(http, conversation, primary, **kwargs):
    return http.post(f"/conversations/{conversation}/messages", json={
        "request_id": str(uuid4()), "model_id": str(primary.model_id), "query": "检查设置", **kwargs})


def context(http, conversation, primary, **params):
    return http.get(f"/conversations/{conversation}/context", params={"model_id": str(primary.model_id), **params})


def ledger(db):
    return len(db.scalars(select(CreditLedgerEntry)).all())


def queued(db, response):
    assert response.status_code == 200, response.text
    return jobs.unpack(db.get(ConversationExecution, UUID(response.json()["request_id"])))


@pytest.mark.parametrize("explicit_off", [False, True])
def test_plain_chat_uses_cc_even_when_search_is_available(astra, monkeypatch, explicit_off):
    http, db, primary = astra
    from app.search import settings
    from app.search.web import SearchConfig
    monkeypatch.setattr(settings, "runtime_config", lambda _db: SearchConfig(version=1, api_key="synthetic",
        timeout_seconds=5, result_count=5, prices={}))
    conversation = create(http)
    search_field = {"web_search": False} if explicit_off else {}
    assert context(http, conversation, primary, **search_field).status_code == 200
    _, _, config, search = queued(db, send(http, conversation, primary, **search_field))
    assert config.site_provider_id == str(primary.id) and config.api_protocol == "chat_completions"
    assert not config.thinking.supports_tools and search is None


def test_explicit_search_and_pdf_must_share_one_same_price_responses(astra, monkeypatch, objects):
    http, db, primary = astra
    from app.search import settings
    from app.search.web import SearchConfig
    monkeypatch.setattr(settings, "runtime_config", lambda _db: SearchConfig(version=1, api_key="synthetic",
        timeout_seconds=5, result_count=5, prices={key: {"unit": "calls", "unit_size": 1, "credits_per_unit": "0"}
                                                 for key in ("web_search", "web_fetch")}))
    plain_responses = add_responses(db, primary)
    add_responses(db, primary, alias="expensive-pdf", pdf=True, expensive=True)
    pdf = upload(http, "scan.pdf", blank_pdf()).json()
    conversation = create(http)
    before = ledger(db)
    rejected = send(http, conversation, primary, web_search=True, attachment_ids=[pdf["id"]],
                    attachment_modes={pdf["id"]: "native_pdf"})
    assert rejected.status_code == 422 and "同价线路" in rejected.text
    assert ledger(db) == before and db.scalars(select(ConversationExecution)).all() == []
    preview = context(http, conversation, primary, web_search=True)
    assert preview.status_code == 200, preview.text
    _, _, search_only, search = queued(db, send(http, create(http), primary, web_search=True))
    assert search_only.site_provider_id == str(plain_responses.id) and search.api_key == "synthetic"
    complete = add_responses(db, primary, alias="same-price-pdf", pdf=True)
    _, _, config, search = queued(db, send(http, conversation, primary, web_search=True, attachment_ids=[pdf["id"]],
                                           attachment_modes={pdf["id"]: "native_pdf"}))
    assert config.site_provider_id == str(complete.id) and config.thinking.supports_tools and search
    assert all(item.api_protocol == "responses" for item in (config, *config.fallback_configs))


def test_explicit_search_cannot_drop_when_site_search_unavailable(astra):
    http, db, primary = astra
    add_responses(db, primary)
    conversation = create(http)
    before = ledger(db)
    for result in (context(http, conversation, primary, web_search=True),
                   send(http, conversation, primary, web_search=True)):
        assert result.status_code == 422 and "联网搜索当前不可用" in result.text
    assert ledger(db) == before and db.scalars(select(ConversationExecution)).all() == []


@pytest.mark.parametrize("pending", [False, True])
def test_reference_and_history_continuation_require_tools_before_hold(astra, objects, pending):
    http, db, primary = astra
    image = upload(http, "scan.pdf", blank_pdf()).json()
    conversation = create(http)
    before = ledger(db)
    rejected = send(http, conversation, primary, resource_ids=[image["resource_id"]])
    assert rejected.status_code == 422 and ledger(db) == before
    responses = add_responses(db, primary)
    _, _, selected, search = queued(db, send(http, conversation, primary, resource_ids=[image["resource_id"]]))
    assert selected.site_provider_id == str(responses.id) and search is None
    history = UUID(create(http))
    store = WindowStore(access_for(http, db), history, selected)
    state, _ = store.load(db)
    invocation = {"role": "assistant", "content": None, "tool_calls": [
        {"id": "lookup", "type": "function", "function": {"name": "discover_knowledge_bases", "arguments": "{}"}}]}
    receipt = {"role": "tool", "tool_call_id": "lookup", "name": "discover_knowledge_bases", "content": "{}"}
    items = [make_item(uuid4(), invocation, "model", config=selected)]
    if not pending:
        items.append(make_item(uuid4(), receipt, "tool", config=selected))
    state.encrypted_suffix = encrypt_items(items)
    responses.enabled = False
    db.commit()
    before = ledger(db)
    assert context(http, history, primary).status_code == 422
    assert send(http, history, primary, web_search=False).status_code == 422
    assert ledger(db) == before
    responses.enabled = True
    db.commit()
    _, _, chosen, _ = queued(db, send(http, history, primary, web_search=False))
    assert chosen.site_provider_id == str(responses.id)


def test_selected_mcp_cannot_be_dropped_and_active_cc_rejects_tool_steering(astra, objects):
    http, db, primary = astra
    owner = access_for(http, db).user_id
    mcp = MCPServer(account_id=owner, owner_id=owner, name="已授权工具", url="https://synthetic.test/mcp",
                    allowed_tools=["lookup"], last_checked_at=datetime.now(timezone.utc))
    db.add(mcp)
    db.commit()
    conversation = create(http)
    assert http.put(f"/conversations/{conversation}/extensions", json={"skill_ids": [],
        "mcp_server_ids": [str(mcp.id)]}).status_code == 200
    before = ledger(db)
    assert context(http, conversation, primary).status_code == 422
    assert send(http, conversation, primary).status_code == 422 and ledger(db) == before
    response = send(http, create(http), primary)
    _, _, active, _ = queued(db, response)
    resource = upload(http, "scan.pdf", blank_pdf()).json()
    info = response.json()
    assert active.api_protocol == "chat_completions"
    steer = http.post(f"/conversations/{info['conversation_id']}/requests/{info['request_id']}/steer", json={
        "message_id": str(uuid4()), "text": "引用这项资料", "resource_ids": [resource["resource_id"]]})
    assert steer.status_code == 422 and "支持工具" in steer.text
    result = send(http, conversation, primary, web_search=True)
    assert result.status_code == 422 and "同价线路" in result.text


def test_explicit_reference_sends_real_responses_tools_and_continues(astra, objects, monkeypatch):
    from httpx_sse import EventSource

    from app.conversations import execution
    from app.model_runtime.client import OpenAICompatibleChatProvider
    from auth_helpers import generation_response
    from test_conversation_streaming import sse, upstream

    http, db, primary = astra
    responses = add_responses(db, primary)
    resource = upload(http, "scan.pdf", blank_pdf()).json()
    requests = []

    def respond(handler, body):
        requests.append((handler.path, body))
        handler.send_response(200)
        handler.send_header("Content-Type", "text/event-stream")
        handler.end_headers()
        output = [{"type": "function_call", "id": "fc_check", "call_id": "call_check",
                   "name": "discover_knowledge_bases", "arguments": "{}"}] if len(requests) == 1 else [{
                       "type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "已检查"}]}]
        sse(handler, {"type": "response.completed", "response": {"id": f"resp_{len(requests)}", "status": "completed",
            "output": output, "usage": {"input_tokens": 220, "output_tokens": 30}}})

    monkeypatch.setattr(execution, "OpenAICompatibleChatProvider", OpenAICompatibleChatProvider)
    conversation = create(http)
    with upstream(respond) as url:
        for line in (primary, responses):
            db.get(ModelConnection, line.connection_id).base_url = url
        db.commit()
        response = send(http, conversation, primary, resource_ids=[resource["resource_id"]])
        assert response.status_code == 200, response.text
        events = [(event.event, event.json()) for event in EventSource(generation_response(response)).iter_sse()]
    assert events[-1][0] == "done" and events[-1][1]["status"] == "completed", events[-1]
    assert len(requests) == 2 and all(path == "/v1/responses" for path, _ in requests)
    assert any(tool.get("name") == "discover_knowledge_bases" for tool in requests[0][1]["tools"])
    assert any(item.get("call_id") == "call_check" and item.get("type") == "function_call_output"
               for item in requests[1][1]["input"])
