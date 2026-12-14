from decimal import Decimal

from app.billing.model_pricing_import import _credits, _cost, _model_entry


def test_models_dev_cost_uses_per_million_and_reference_credits():
    unit, credits = _credits(Decimal("0.3"), Decimal("100"))
    assert unit == 1000 and credits == "0.03"


def test_very_small_cost_adapts_to_million_token_unit():
    unit, credits = _credits(Decimal("0.0001"), Decimal("100"))
    assert unit == 1_000_000 and credits == "0.01"


def test_missing_and_tiered_costs_are_not_free():
    assert _cost(None) == (None, "missing_cost")
    assert _cost([{"up_to": 1000, "input": 1}]) == (None, "tiered_cost")


def test_import_entry_requires_all_three_model_capabilities():
    entry = _model_entry("p", {"name": "P"}, "m", {
        "name": "M", "modalities": {"input": ["text"], "output": ["text"]},
        "limit": {"context": 1000, "output": 100}, "cost": {"input": 1, "output": 2},
    }, Decimal("100"), None)
    assert entry["action"] == "skipped" and entry["reason"] == "missing_cost"
