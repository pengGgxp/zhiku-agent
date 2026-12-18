from decimal import Decimal
from fractions import Fraction
import json

import pytest

from app.billing.model_pricing_import import _credits, _cost, _model_entry, _source_decimal


def test_models_dev_cost_uses_per_million_and_reference_credits():
    unit, credits = _credits(Decimal("0.3"), Decimal("100"))
    assert unit == 1_000_000 and credits == "30"


@pytest.mark.parametrize(("cost", "rate", "expected"), [
    ("0.000001", 100, "0.0001"),
    ("0", Fraction(100, 3), "0"),
    ("0.03", Fraction(100, 3), "1"),
    ("0.1", Fraction(100, 3), None),
    ("0.0000001", 100, None),
    ("21474836.47", 100, "2147483647"),
    ("21474836.470001", 100, None),
    ("1e100000", 100, None),
    ("1e-100000", 100, None),
])
def test_import_never_rounds_or_falls_back_to_thousands(cost, rate, expected):
    assert _credits(Decimal(cost), rate) == ((1_000_000, expected) if expected is not None else (None, None))


def test_raw_usd_numbers_do_not_round_into_valid_rates():
    cost = json.loads('{"input":0.3,"cache_read":0.0,"output":0.300000000000000001}', parse_float=_source_decimal)
    entry = _model_entry("p", {}, "m", {"cost": cost}, Fraction(100), None)
    assert entry["prices"] == {"input": 0.3, "cache_read": 0.0, "output": "0.300000000000000001"}
    assert entry["prices"] == entry["metadata"]["cost_usd_per_1m"]
    assert entry["action"] == "skipped" and entry["reason"] == "precision_overflow" and entry["after"] is None


def test_missing_and_tiered_costs_are_not_free():
    assert _cost(None) == (None, "missing_cost")
    assert _cost([{"up_to": 1000, "input": 1}]) == (None, "tiered_cost")


def test_import_entry_requires_all_three_model_capabilities():
    entry = _model_entry("p", {"name": "P"}, "m", {
        "name": "M", "modalities": {"input": ["text"], "output": ["text"]},
        "limit": {"context": 1000, "output": 100}, "cost": {"input": 1, "output": 2},
    }, Decimal("100"), None)
    assert entry["action"] == "skipped" and entry["reason"] == "missing_cost"
