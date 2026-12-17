from decimal import Decimal
from uuid import UUID

import httpx
import pytest
from sqlalchemy import select

from app.knowledge import routes
from app.model_runtime.client import OpenAICompatibleChatProvider
from app.models import CatalogModel, KnowledgeBase, LLMProviderConfig, ModelBillingSettings, ModelCallUsage, ModelConnection, SiteModelProvider, UsageEvent
from test_auth import accounts
from test_conversations import add_document
from test_shared_providers import provider, setup_site


@pytest.mark.parametrize("metered", [False, True])
def test_answer_fallback_freezes_sale_and_records_actual_mapping(accounts, monkeypatch, metered):
    http, db, identity = setup_site(accounts, monkeypatch)
    first, backup = provider(http, "first", 2), provider(http, "backup", 2)
    primary = db.get(SiteModelProvider, UUID(first["id"]))
    alternate = db.get(SiteModelProvider, UUID(backup["id"]))
    alternate.model_id = primary.model_id
    primary.priority, alternate.priority = 200, 100
    db.get(ModelConnection, primary.connection_id).default_multiplier = 8
    db.get(ModelConnection, alternate.connection_id).default_multiplier = 3
    db.get(ModelBillingSettings, 1).enabled = metered
    db.commit()
    library = http.post("/knowledge-bases", json={"name": "Evidence"}).json()
    add_document(db, db.get(KnowledgeBase, UUID(library["id"])), "needle is supported evidence")
    calls = []

    def post(url, **kwargs):
        calls.append(kwargs["json"]["model"])
        if len(calls) == 1:
            return httpx.Response(429)
        with db.begin_nested():
            db.get(CatalogModel, primary.model_id).prices = {
                key: {**value, "credits_per_unit": "999"}
                for key, value in db.get(CatalogModel, primary.model_id).prices.items()}
        db.commit()
        return httpx.Response(200, json={"choices": [{"message": {"content": "supported answer"}}],
            "usage": {"prompt_tokens": 1000, "completion_tokens": 1000}})

    monkeypatch.setattr(httpx, "post", post)
    monkeypatch.setattr(routes, "OpenAICompatibleChatProvider", OpenAICompatibleChatProvider)
    response = http.post(f"/knowledge-bases/{library['id']}/answer", json={
        "model_id": first["model_id"], "query": "needle"})
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["model_id"] == first["model_id"] and result["model_name"] == "first"
    assert result["citations"] and len(calls) == 2
    assert all(key not in result for key in ("provider_id", "provider_name", "model"))
    binding = db.scalar(select(LLMProviderConfig).where(LLMProviderConfig.site_provider_id == alternate.id))
    events = db.scalars(select(UsageEvent).where(UsageEvent.capability.in_(
        ("llm_input_tokens", "llm_output_tokens", "llm_cached_input_tokens")))).all()
    assert sum(event.credits for event in events) == Decimal(4)
    assert all(event.provider_id == binding.id for event in events)
    assert all(Decimal(str(event.policy_snapshot["credits_per_unit"])) == 2 for event in events)
    if metered:
        attempts = db.scalars(select(ModelCallUsage).order_by(ModelCallUsage.round)).all()
        assert len(attempts) == 2 and attempts[-1].provider_id == binding.id
        assert {value["mapping_id"] for value in attempts[-1].prices.values()} == {str(alternate.id)}
        assert {Decimal(value["cost_credits_per_unit"]) for value in attempts[-1].prices.values()} == {Decimal(6)}
