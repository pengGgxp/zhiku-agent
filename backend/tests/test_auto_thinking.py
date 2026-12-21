from contextlib import contextmanager
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy.orm import sessionmaker

from app.model_catalog import providers, routing
from app.model_catalog.thinking import ASTRA_EFFORTS, resolve_thinking
from app.model_runtime.client import OpenAICompatibleChatProvider
from app.models import Conversation, SiteModelProvider
from test_auth import accounts  # noqa: F401
from test_model_routing import catalog, rate  # noqa: F401
from test_shared_providers import provider, setup_site


@pytest.mark.parametrize("protocol", ["chat_completions", "responses"])
def test_verified_astra_default_follows_provider_and_explicit_levels_reach_wire(catalog, protocol):
    db, owner, model, primary, _, _ = catalog
    model.canonical_model_id = "openai/gpt-6.3-astra"
    model.technical_parameters = {"max_output_tokens": 2048}
    primary.chat_protocol = protocol
    db.commit()
    public = routing.public_models(db, owner.id)["models"][0]["thinking"]
    assert public["source"] == "inherited" and public["default_option_id"] is None
    assert [option["id"] for option in public["options"]] == list(ASTRA_EFFORTS)
    base = {"bind": False, "thinking_config_version": public["version"]}
    default = providers.request_chat_config(db, owner.id, model.id, **base)
    assert default.thinking.snapshot()["label"] == "跟随供应商"
    text = [{"role": "user", "content": "检查思考"}]
    payload = OpenAICompatibleChatProvider(config=default)._payload(text)
    assert "reasoning" not in payload and "reasoning_effort" not in payload and "temperature" not in payload
    assert payload["max_completion_tokens" if protocol == "chat_completions" else "max_output_tokens"] == 2048
    for level in ASTRA_EFFORTS:
        selected = providers.request_chat_config(db, owner.id, model.id, thinking_option_id=level, **base)
        payload = OpenAICompatibleChatProvider(config=selected)._payload(text)
        assert (payload["reasoning_effort"] if protocol == "chat_completions" else payload["reasoning"]["effort"]) == level
    with pytest.raises(HTTPException) as invalid:
        providers.request_chat_config(db, owner.id, model.id, thinking_option_id="none", **base)
    assert invalid.value.status_code == 422
    assert not primary.thinking_config and primary.thinking_version == 0


def test_public_boolean_does_not_invent_levels_and_technical_false_suppresses_manual(catalog):
    db, owner, model, primary, _, _ = catalog
    model.canonical_model_id = "other/gpt-6.3-astra"
    primary.name = "Astra 6.3"
    assert resolve_thinking(primary).source == "unconfigured"
    model.technical_parameters = {"supports_reasoning": True}
    policy = resolve_thinking(primary)
    assert policy.source == "provider_default" and not policy.config.options
    assert policy.select().parameters() == {} and policy.select().snapshot()["label"] == "跟随供应商"
    primary.thinking_config = {"kind": "fixed", "adapter": "deepseek", "supports_tools": False}
    primary.thinking_version = 2
    assert resolve_thinking(primary).select().parameters() == {"thinking": {"type": "enabled"}}
    before = resolve_thinking(primary).version
    primary.technical_parameters = {"supports_reasoning": False}
    restricted = resolve_thinking(primary)
    assert restricted.source == "restricted" and restricted.version != before
    assert restricted.select().kind == "unsupported" and restricted.select().parameters() == {}
    assert restricted.select().supports_tools is False
    assert primary.thinking_config["kind"] == "fixed"
    db.commit()
    with pytest.raises(HTTPException) as stale:
        providers.request_chat_config(db, owner.id, model.id, thinking_config_version=before, bind=False)
    assert stale.value.status_code == 409


def test_tool_media_and_thinking_require_one_same_price_line(catalog):
    db, owner, model, primary, cheap, expensive = catalog
    model.canonical_model_id = "openai/gpt-6.3-astra"
    model.technical_parameters = {"input_modalities": ["text", "pdf"], "supports_tools": True}
    cheap.chat_protocol = expensive.chat_protocol = "responses"
    cheap.technical_parameters = {"input_modalities": ["text"]}
    expensive.technical_parameters = {"supports_tools": False}
    db.commit()
    public = routing.public_models(db, owner.id)["models"][0]
    assert not public["supports_tools"]
    assert {tuple(profile["input_modalities"]) for profile in public["input_modality_options"] if profile["supports_tools"]} == {("text",)}
    args = {"bind": False, "thinking_option_id": "high", "thinking_config_version": public["thinking"]["version"]}
    assert providers.request_chat_config(db, owner.id, model.id, **args).site_provider_id == str(primary.id)
    assert providers.request_chat_config(db, owner.id, model.id, require_tools=True, **args).site_provider_id == str(cheap.id)
    requirements = dict(required_input_modalities={"pdf"}, require_attachments=True, require_tools=True)
    with pytest.raises(HTTPException) as split:
        providers.request_chat_config(db, owner.id, model.id, **requirements, **args)
    assert split.value.status_code == 503
    expensive.technical_parameters = {}
    expensive.legacy_prices = {key: rate(99) for key in routing.CHAT_PRICES}
    db.commit()
    with pytest.raises(HTTPException) as wrong_price:
        providers.request_chat_config(db, owner.id, model.id, **requirements, **args)
    assert wrong_price.value.status_code == 503
    expensive.legacy_prices = {}
    db.commit()
    chosen = providers.request_chat_config(db, owner.id, model.id, **requirements, **args)
    assert chosen.site_provider_id == str(expensive.id) and chosen.api_protocol == "responses"
    assert chosen.thinking.parameters() == {"reasoning_effort": "high"} and chosen.thinking.supports_tools
    assert not chosen.fallback_configs


@pytest.mark.parametrize("backup_high", [("high", "high"), ("strong", "high"), ("high", "xhigh")])
def test_public_profiles_match_explicit_and_default_thinking_routes(catalog, monkeypatch, backup_high):
    db, owner, model, primary, backup, spare = catalog
    model.canonical_model_id = "openai/gpt-6.3-astra"
    model.technical_parameters = {"input_modalities": ["text", "pdf"], "supports_tools": True}
    primary.technical_parameters = {"supports_attachments": False}
    backup.chat_protocol = "responses"
    high_id, high_value = backup_high
    compatible_on_high = (high_id, high_value) == ("high", "high")
    backup.thinking_config = {"kind": "effort", "adapter": "openai",
        "default_option_id": "low" if compatible_on_high else None,
        "options": [{"id": "low", "label": "低", "value": "low"},
                    {"id": high_id, "label": "高", "value": high_value}]}
    spare.enabled = False
    db.commit()
    original = routing.resolve_candidates
    calls = []

    def track(*args, **kwargs):
        calls.append(kwargs["capability"])
        return original(*args, **kwargs)

    monkeypatch.setattr(routing, "resolve_candidates", track)
    item, = routing.public_models(db, owner.id)["models"]
    assert calls == ["chat"]
    base = {"input_modalities": ["text"], "supports_attachments": False, "supports_tools": False}
    media_tools = {"input_modalities": ["pdf", "text"], "supports_attachments": True, "supports_tools": True}
    explicit = item["input_modality_options_by_thinking_option"]
    assert set(explicit) == set(ASTRA_EFFORTS)
    assert item["input_modality_options"] == ([base] if compatible_on_high else [base, media_tools])
    assert explicit["low"] == [base, media_tools]
    assert explicit["high"] == ([base, media_tools] if compatible_on_high else [base])
    assert all(explicit[level] == [base] for level in ("medium", "xhigh", "max"))
    args = {"bind": False, "thinking_config_version": item["thinking"]["version"],
            "required_input_modalities": {"pdf"}, "require_attachments": True, "require_tools": True}
    for option, profiles in [(None, item["input_modality_options"]), *explicit.items()]:
        if media_tools in profiles:
            config = providers.request_chat_config(db, owner.id, model.id, thinking_option_id=option, **args)
            assert config.site_provider_id == str(backup.id)
            assert config.thinking.value == option and config.thinking.supports_tools
        else:
            with pytest.raises(HTTPException) as unavailable:
                providers.request_chat_config(db, owner.id, model.id, thinking_option_id=option, **args)
            assert unavailable.value.status_code == 503


def test_omitted_option_can_differ_from_explicit_selection_of_same_default(catalog):
    db, owner, model, primary, backup, spare = catalog
    model.canonical_model_id = "openai/gpt-6.3-astra"
    primary.thinking_config = {"kind": "effort", "adapter": "openai", "default_option_id": "low",
        "options": [{"id": "low", "label": "低", "value": "low"}]}
    backup.thinking_config = {**primary.thinking_config, "default_option_id": "economy",
        "options": [{"id": "economy", "label": "低", "value": "low"}]}
    backup.chat_protocol = "responses"
    spare.enabled = False
    db.commit()
    item, = routing.public_models(db, owner.id)["models"]
    assert item["thinking"]["default_option_id"] == "low"
    assert [profile["supports_tools"] for profile in item["input_modality_options"]] == [False, True]
    explicit = item["input_modality_options_by_thinking_option"]["low"]
    assert [profile["supports_tools"] for profile in explicit] == [False]
    args = {"bind": False, "thinking_config_version": item["thinking"]["version"], "require_tools": True}
    assert providers.request_chat_config(db, owner.id, model.id, **args).site_provider_id == str(backup.id)
    with pytest.raises(HTTPException) as unavailable:
        providers.request_chat_config(db, owner.id, model.id, thinking_option_id="low", **args)
    assert unavailable.value.status_code == 503


def test_management_preview_manual_reset_and_stable_diagnostic_version(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    item = provider(client)
    row = db.get(SiteModelProvider, UUID(item["id"]))
    row.catalog_model.canonical_model_id = "openai/gpt-6.3-astra"
    db.commit()
    url = f"/site/admin/llm-providers/{row.id}"
    new = client.get(url).json()
    assert new["thinking"]["kind"] == "unconfigured" and new["thinking_version"] == 0
    assert new["effective_thinking"]["kind"] == "effort" and new["thinking_source"] == "inherited"
    auto_version = new["effective_thinking_version"]
    preview = client.post(f"{url}/thinking/preview", json={"version": new["version"], "thinking": None})
    assert preview.status_code == 200, preview.text
    assert preview.json()["thinking_version"] == auto_version and "reasoning_effort" not in preview.json()["parameters"]
    high = client.post(f"{url}/thinking/preview", json={"version": new["version"], "option_id": "high"})
    assert high.status_code == 200 and high.json()["parameters"]["reasoning_effort"] == "high"
    body = {key: new[key] for key in ("version", "name", "model", "connection_id", "connection_version", "enabled")}
    manual = {"kind": "effort", "adapter": "openai", "default_option_id": "small",
              "options": [{"id": "small", "label": "低", "value": "low"}]}
    wrong = {**manual, "options": [{"id": "small", "label": "关", "value": "none"}]}
    assert client.put(url, json={**body, "thinking": wrong}).status_code == 422
    saved = client.put(url, json={**body, "thinking": manual})
    assert saved.status_code == 200, saved.text
    data = saved.json()
    assert data["thinking_source"] == "manual" and data["thinking_version"] == 1
    assert data["effective_thinking"]["default_option_id"] == "small"
    assert data["automatic_thinking_source"] == "inherited" and data["automatic_thinking"]["default_option_id"] is None
    reset = client.put(url, json={**body, "version": data["version"], "thinking": None})
    assert reset.status_code == 200, reset.text
    assert reset.json()["thinking_source"] == "inherited" and reset.json()["effective_thinking_version"] != auto_version
    assert db.get(SiteModelProvider, row.id).thinking_config == {}


def test_inherited_diagnostic_matches_wire_and_replays_the_original_receipt(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    mapping = provider(client)
    row = db.get(SiteModelProvider, UUID(mapping["id"]))
    row.catalog_model.canonical_model_id = "openai/gpt-6.3-astra"
    row.published = False
    db.commit()
    monkeypatch.setattr("app.infra.db.SessionLocal", sessionmaker(bind=db.get_bind()))
    seen = []

    @contextmanager
    def stream(*args, **kwargs):
        seen.append(kwargs["json"])
        yield httpx.Response(200, headers={"content-type": "text/event-stream"}, content=(
            'data: {"choices":[{"delta":{"content":"391"},"finish_reason":"stop"}]}\n\n'
            'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n'
            'data: [DONE]\n\n'))

    monkeypatch.setattr(httpx, "stream", stream)
    url = f"/site/admin/llm-providers/{row.id}"
    settings = client.get(url).json()
    payload = {"request_id": str(uuid4()), "version": settings["version"],
               "connection_version": settings["connection_version"],
               "thinking_config_version": settings["effective_thinking_version"], "option_id": "high"}
    probe = client.post(f"{url}/thinking/test", json=payload)
    assert probe.status_code == 200 and probe.json()["completed"], probe.text
    assert probe.json()["parameters"]["reasoning_effort"] == seen[0]["reasoning_effort"] == "high"
    row.catalog_model.technical_parameters = {"supports_reasoning": False}
    db.commit()
    assert client.post(f"{url}/thinking/test", json=payload).json() == probe.json()
    stale = client.post(f"{url}/thinking/test", json={**payload, "request_id": str(uuid4())})
    assert stale.status_code == 409 and len(seen) == 1


def test_queued_thinking_is_frozen_and_backups_cannot_change_the_default(catalog):
    from app.conversations.jobs import enqueue, unpack
    from app.identity.auth import Access

    db, owner, model, primary, cheap, expensive = catalog
    model.canonical_model_id = "openai/gpt-6.3-astra"
    cheap.thinking_config = {"kind": "effort", "adapter": "openai", "default_option_id": "low",
                             "options": [{"id": "low", "label": "低", "value": "low"}]}
    expensive.chat_protocol = "responses"
    conversation = Conversation(account_id=owner.id, owner_id=owner.id)
    db.add(conversation)
    db.flush()
    default = providers.request_chat_config(db, owner.id, model.id, bind=False)
    assert default.site_provider_id == str(primary.id) and not default.fallback_configs
    explicit = providers.request_chat_config(db, owner.id, model.id, thinking_option_id="high", bind=False)
    row = enqueue(db, conversation.id, None, uuid4(), Access(owner.id, "session"), 0, explicit)
    model.technical_parameters = {"supports_reasoning": False}
    db.commit()
    _, _, restored, _ = unpack(row)
    assert restored.thinking.source == "inherited" and restored.thinking.version == explicit.thinking.version
    assert restored.thinking.parameters() == {"reasoning_effort": "high"}
    assert providers.request_chat_config(db, owner.id, model.id, bind=False).thinking.kind == "unsupported"


def test_readiness_validates_effective_chat_without_blocking_other_capabilities(catalog):
    from app.billing.model_readiness import describe_lines
    from app.models import ModelConnection

    db, _, model, primary, _, _ = catalog
    model.capabilities = ["chat", "rerank"]
    model.prices = {**model.prices, "rerank": {**rate(0), "unit": "requests", "unit_size": 1}}
    primary.chat_protocol = "responses"
    primary.thinking_config = {"kind": "fixed", "adapter": "deepseek"}
    connection = db.get(ModelConnection, primary.connection_id)
    pairs = [(primary, connection)]
    credentials = {connection.id: True}
    invalid = describe_lines(model, pairs, credentials=credentials)[0]
    assert invalid.reasons == {"chat": "capability_unconfigured", "rerank": None}
    model.technical_parameters = {"supports_reasoning": False}
    restricted = describe_lines(model, pairs, credentials=credentials)[0]
    assert restricted.reasons == {"chat": None, "rerank": None}
