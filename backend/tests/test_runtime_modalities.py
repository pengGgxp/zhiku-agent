from dataclasses import replace
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException

from app.model_catalog import providers, routing
from app.model_catalog.runtime_parameters import effective_chat_parameters
from app.model_runtime.client import ChatProviderConfig, LLMNotExecutedError, OpenAICompatibleChatProvider
from app.models import Conversation, SiteModelProvider
from test_auth import accounts  # noqa: F401
from test_model_routing import catalog, rate  # noqa: F401
from test_shared_providers import provider, setup_site


def configured_line(standard=None, line=None, *, protocol="chat_completions", legacy=False, canonical=None):
    model = SimpleNamespace(technical_parameters=standard, canonical_model_id=canonical)
    return SimpleNamespace(catalog_model=model, technical_parameters=line, supports_images=legacy,
                           context_capacity=None, max_output_tokens=None, chat_protocol=protocol)


@pytest.mark.parametrize("standard,line,legacy,expected", [
    ({"input_modalities": ["text", "image", "pdf", "audio"]}, None, False, ["text", "image", "pdf", "audio"]),
    ({"input_modalities": ["text", "image", "pdf"]}, {"input_modalities": ["text", "audio", "pdf"]}, True, ["text", "pdf"]),
    ({"input_modalities": ["text", "image"], "supports_attachments": False}, {"supports_attachments": True}, True, ["text"]),
    ({"input_modalities": ["text", "pdf"]}, {"supports_attachments": False}, True, ["text"]),
    (None, {"input_modalities": ["text", "audio", "video"]}, False, ["text", "audio"]),
    (None, {"input_modalities": []}, True, []),
    (None, None, False, ["text"]),
    (None, None, True, ["text", "image"]),
    ({"output_modalities": ["image"]}, None, False, ["text"]),
])
def test_input_declaration_precedence_and_no_generation_inference(standard, line, legacy, expected):
    mapping = configured_line(standard, line, legacy=legacy)
    assert effective_chat_parameters(mapping)["input_modalities"] == sorted(expected)


@pytest.mark.parametrize("canonical,protocol,audio", [
    ("openai/gpt-6.3-astra", "chat_completions", False),
    ("openai/gpt-6.3-astra", "responses", True),
    ("other/gpt-6.3-astra", "chat_completions", True),
    (None, "gemini", True),
    (None, "anthropic", False),
])
def test_protocol_and_trusted_canonical_limit_audio(canonical, protocol, audio):
    mapping = configured_line({"input_modalities": ["text", "image", "pdf", "audio"]},
                              protocol=protocol, canonical=canonical)
    assert effective_chat_parameters(mapping)["input_modalities"] == (["audio"] if audio else []) + ["image", "pdf", "text"]


def test_admin_and_public_return_effective_inherited_media_for_existing_line(accounts, monkeypatch):
    client, db, _ = setup_site(accounts, monkeypatch)
    mapping = provider(client)
    row = db.get(SiteModelProvider, UUID(mapping["id"]))
    assert not row.supports_images
    row.catalog_model.technical_parameters = {"input_modalities": ["text", "image", "pdf"]}
    db.commit()
    detail = client.get(f"/site/admin/model-mappings/{row.id}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["technical_parameters"] == {}
    assert detail.json()["effective_technical_parameters"]["input_modalities"] == ["image", "pdf", "text"]
    assert detail.json()["supports_images"] is True and detail.json()["legacy_supports_images"] is False
    available = client.get("/models/available")
    assert available.status_code == 200, available.text
    selected, = available.json()["providers"]
    assert selected["id"] == str(row.model_id) and selected["input_modalities"] == ["image", "pdf", "text"]
    assert selected["supports_images"] is True and selected["capabilities"] == ["chat"]
    db.refresh(row)
    assert row.supports_images is False and row.technical_parameters == {}


def test_public_directory_and_admission_use_single_media_compatible_same_price_line(catalog):
    db, owner, model, primary, cheap, expensive = catalog
    model.technical_parameters = {"input_modalities": ["text", "image", "pdf", "audio"]}
    primary.technical_parameters = {"input_modalities": ["text"], "supports_attachments": False}
    cheap.technical_parameters = {"input_modalities": ["text", "image", "pdf"]}
    cheap.thinking_version = 3
    expensive.technical_parameters = {"input_modalities": ["text", "audio"]}
    db.commit()
    item, = routing.public_models(db, owner.id)["models"]
    assert item["capabilities"] == ["chat"] and item["output_modalities"] == ["text"]
    assert item["input_modalities"] == ["text"] and not item["supports_images"]
    assert item["input_modality_options"] == [
        {"input_modalities": ["text"], "supports_attachments": False, "supports_tools": True},
        {"input_modalities": ["image", "pdf", "text"], "supports_attachments": True, "supports_tools": True},
        {"input_modalities": ["audio", "text"], "supports_attachments": True, "supports_tools": True},
    ]
    assert str(cheap.id) not in str(item) and "private-key" not in str(item)
    config = providers.request_chat_config(db, owner.id, model.id, thinking_config_version=item["thinking"]["version"],
                                           bind=False, required_input_modalities={"image"})
    assert config.site_provider_id == str(cheap.id)
    assert config.thinking.version == 3
    assert config.effective_input_modalities == ("image", "pdf", "text")
    with pytest.raises(HTTPException) as stale:
        providers.request_chat_config(db, owner.id, model.id, thinking_config_version=3,
                                      bind=False, required_input_modalities={"image"})
    assert stale.value.status_code == 409
    config = providers.request_chat_config(db, owner.id, model.id, bind=False, require_attachments=True)
    assert config.site_provider_id == str(cheap.id)
    with pytest.raises(HTTPException) as mixed:
        providers.request_chat_config(db, owner.id, model.id, bind=False, required_input_modalities={"pdf", "audio"})
    assert mixed.value.status_code == 503
    cheap.legacy_prices = {key: rate(8) for key in routing.CHAT_PRICES}
    db.commit()
    with pytest.raises(HTTPException) as different_price:
        providers.request_chat_config(db, owner.id, model.id, bind=False, required_input_modalities={"image"})
    assert different_price.value.status_code == 503
    assert all("image" not in option["input_modalities"] for option in
               routing.public_models(db, owner.id)["models"][0]["input_modality_options"])


def test_request_freezes_input_and_never_uses_backup_that_drops_native_pdf():
    backup = ChatProviderConfig("https://example.test", "secret", "text-only", catalog_model_id="model",
                                input_modalities=["text"])
    good_backup = replace(backup, model="pdf-backup", input_modalities=["text", "pdf", "audio"])
    primary = replace(backup, model="primary", input_modalities=["text", "pdf"],
                      fallback_configs=(backup, good_backup))
    assert primary.effective_input_modalities == ("text", "pdf")
    legacy = ChatProviderConfig("https://example.test", "secret", "legacy", supports_images=True)
    assert legacy.effective_input_modalities == ("image", "text")
    assert replace(legacy, supports_attachments=False).effective_input_modalities == ("text",)
    provider = OpenAICompatibleChatProvider(config=primary)
    provider.load_route = lambda config: config
    attempted = []

    def operation():
        attempted.append((provider.config.model, provider.config.effective_input_modalities))
        if provider.config.model == "primary":
            raise LLMNotExecutedError("未发送")
        return "ok"

    messages = [{"role": "user", "content": [{"type": "input_file", "filename": "test.pdf",
                  "file_data": "data:application/pdf;base64,JVBERg=="}]}]
    assert provider.invoke_routed(operation, messages) == "ok"
    assert attempted == [("primary", ("text", "pdf")), ("pdf-backup", ("text", "pdf"))]


def test_queue_roundtrip_keeps_each_line_frozen_without_keys(catalog):
    from app.conversations.jobs import enqueue, unpack
    from app.identity.auth import Access

    db, owner, model, _, cheap, _ = catalog
    model.technical_parameters = {"input_modalities": ["text", "image", "pdf"]}
    cheap.technical_parameters = {"input_modalities": ["text"]}
    conversation = Conversation(account_id=owner.id, owner_id=owner.id)
    db.add(conversation)
    db.flush()
    queued = providers.request_chat_config(db, owner.id, model.id, bind=False)
    saved = enqueue(db, conversation.id, None, uuid4(), Access(owner.id, "session"), 0, queued)
    model.technical_parameters = {"input_modalities": ["text"]}
    db.commit()
    _, _, restored, _ = unpack(saved)
    assert restored.effective_input_modalities == ("image", "pdf", "text")
    assert [line.effective_input_modalities for line in restored.fallback_configs] == [
        ("text",), ("image", "pdf", "text"),
    ]
    assert all(not line.api_key for line in (restored, *restored.fallback_configs))
