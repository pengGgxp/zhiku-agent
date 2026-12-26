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
from test_resources import resource_store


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
def test_resource_prefers_tools_but_history_requires_them_before_hold(astra, objects, pending):
    http, db, primary = astra
    image = upload(http, "scan.pdf", blank_pdf()).json()
    conversation = create(http)
    _, _, plain, _ = queued(db, send(http, create(http), primary, resource_ids=[image["resource_id"]]))
    assert plain.site_provider_id == str(primary.id) and not plain.thinking.supports_tools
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


def test_selected_mcp_cannot_be_dropped_but_active_cc_accepts_resources(astra, objects):
    http, db, primary = astra
    owner = access_for(http, db).user_id
    mcp = MCPServer(account_id=owner, owner_id=owner, name="已授权工具", url="https://synthetic.test/mcp",
                    tools=[{"name": "lookup", "inputSchema": {"type": "object"}}],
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
    assert steer.status_code == 200 and steer.json()["status"] == "pending"
    result = send(http, conversation, primary, web_search=True)
    assert result.status_code == 422 and "同价线路" in result.text


def test_workspace_slash_skill_selection_uses_live_manifest_and_is_scoped(astra, resource_store):
    from app.models import Conversation
    from test_skill_workspace_api import manifest, write

    http, db, primary = astra
    path = ".skills/report/SKILL.md"
    asset = write(http, path, manifest("report"))
    catalog = http.get("/agent/skills")
    assert catalog.status_code == 200 and path in {item["manifest_path"] for item in catalog.json()}
    choices = {"skill_ids": [path], "mcp_server_ids": []}
    created = http.post("/conversations", json=choices)
    assert created.status_code == 201 and created.json()["skill_ids"] == [path]
    conversation = created.json()["id"]
    unrelated = create(http)
    assert http.get(f"/conversations/{unrelated}").json()["skill_ids"] == []
    for bad_path in (".skills/unknown/SKILL.md", "../report/SKILL.md"):
        invalid = http.put(f"/conversations/{conversation}/extensions", json={**choices, "skill_ids": [bad_path]})
        assert invalid.status_code == 404
    edited = create(http)
    updated = http.put(f"/conversations/{edited}/extensions", json=choices)
    assert updated.status_code == 200 and updated.json()["skill_ids"] == [path]
    before = ledger(db)
    assert http.get(f"/conversations/{conversation}").json()["skill_ids"] == [path]
    assert context(http, conversation, primary).status_code == 422
    assert send(http, conversation, primary).status_code == 422 and ledger(db) == before
    assert context(http, unrelated, primary).status_code == 200
    responses = add_responses(db, primary)
    _, _, selected, _ = queued(db, send(http, edited, primary))
    assert selected.site_provider_id == str(responses.id)
    assert http.delete(f"/resources/{asset['id']}").status_code == 204
    assert http.get(f"/conversations/{conversation}").json()["skill_ids"] == []
    assert context(http, conversation, primary).status_code == 200
    _, _, config, _ = queued(db, send(http, conversation, primary))
    assert config.api_protocol == "chat_completions"
    assert db.get(Conversation, UUID(conversation)).skill_ids == [path]


def test_extension_listing_batches_current_permissions_and_keeps_effective_legacy_ids(astra):
    from sqlalchemy import event

    from app.models import AgentSkill, Conversation, User

    http, db, primary = astra
    owner = access_for(http, db).user_id
    stranger = User(email="extension-stranger@example.test", name="Other")
    db.add(stranger)
    db.flush()

    def skill(user, name):
        return AgentSkill(account_id=user, owner_id=user, name=name, description="方法", markdown="纪要")

    def server(user, name, allowed):
        return MCPServer(account_id=user, owner_id=user, name=name, url="https://synthetic.test/mcp",
            tools=[{"name": "lookup", "inputSchema": {"type": "object"}}], allowed_tools=allowed,
            last_checked_at=datetime.now(timezone.utc))

    own_skill = skill(owner, "有效旧技能")
    foreign_skill = skill(stranger.id, "私有技能")
    own_server = server(owner, "有效 MCP", ["lookup"])
    revoked_server = server(owner, "授权已撤销", ["previous-tool"])
    foreign_server = server(stranger.id, "私有 MCP", ["lookup"])
    db.add_all([own_skill, foreign_skill, own_server, revoked_server, foreign_server])
    db.flush()
    legacy_skills = [str(uuid4()), str(own_skill.id), str(foreign_skill.id)]
    legacy_servers = [str(revoked_server.id), str(own_server.id), str(foreign_server.id)]
    conversations = [Conversation(owner_id=owner, account_id=owner, extensions_initialized=True,
        skill_ids=legacy_skills, mcp_server_ids=legacy_servers) for _ in range(3)]
    db.add_all(conversations)
    db.commit()
    candidates = {str(item.id) for item in conversations}
    identifier = str(conversations[0].id)
    statements = []

    def capture(_conn, _cursor, statement, _params, _ctx, _multiple):
        statements.append(statement.lower())

    engine = db.get_bind()
    event.listen(engine, "before_cursor_execute", capture)
    try:
        listing = http.get("/conversations")
    finally:
        event.remove(engine, "before_cursor_execute", capture)
    assert listing.status_code == 200 and sum("from mcp_servers" in sql for sql in statements) == 1
    assert sum("from agent_skills" in sql for sql in statements) == 1
    rows = [item for item in listing.json()["items"] if item["id"] in candidates]
    assert len(rows) == 3
    assert all(item["skill_ids"] == [str(own_skill.id)] and item["mcp_server_ids"] == [str(own_server.id)] for item in rows)
    before = ledger(db)
    assert context(http, identifier, primary).status_code == 422
    assert send(http, identifier, primary).status_code == 422 and ledger(db) == before
    own_server.allowed_tools = []
    db.commit()
    assert http.get(f"/conversations/{identifier}").json()["mcp_server_ids"] == []
    assert send(http, identifier, primary).status_code == 422 and ledger(db) == before
    own_skill.enabled = False
    db.commit()
    detail = http.get(f"/conversations/{identifier}").json()
    assert detail["skill_ids"] == detail["mcp_server_ids"] == []
    assert context(http, identifier, primary).status_code == 200
    _, _, config, _ = queued(db, send(http, identifier, primary))
    assert config.api_protocol == "chat_completions"
    db.expire_all()
    assert db.get(Conversation, UUID(identifier)).mcp_server_ids == legacy_servers
    assert db.get(Conversation, UUID(identifier)).skill_ids == legacy_skills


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
