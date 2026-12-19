from decimal import Decimal
from fractions import Fraction
import json

import pytest

from app.billing.model_pricing_import import _candidate_prices, _canonical_id, _credits, _cost, _entry, _source_decimal


def test_models_dev_cost_uses_per_million_and_reference_credits():
    assert _credits(Decimal("0.3"), Decimal("100")) == (1_000_000, "30")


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
    entry = _entry({}, "p", {}, "m", {"cost": cost, "modalities": {"input": ["text"], "output": ["text"]}})
    assert entry["prices"] == {"input": "0.3", "cache_read": "0.0", "output": "0.300000000000000001"}
    prices, issues, available = _candidate_prices(entry, Fraction(100))
    assert not available and issues == {"output_tokens": "precision_overflow"}
    assert prices["llm_cached_input_tokens"]["credits_per_unit"] == "0"


def test_missing_and_tiered_costs_are_not_free():
    assert _cost(None) == (None, "missing_cost")
    assert _cost([{"up_to": 1000, "input": 1}]) == (None, "tiered_cost")


def test_input_and_output_price_required_but_optional_cache_prices_not_invented():
    entry = _entry({}, "p", {"name": "P"}, "m", {"name": "M", "modalities": {"input": ["text"], "output": ["text"]},
                    "limit": {"context": 1000, "output": 100}, "cost": {"input": 1, "output": 2}})
    prices, issues, available = _candidate_prices(entry, Decimal("100"))
    assert available and not issues and set(prices) == {"llm_input_tokens", "llm_output_tokens"}
    entry["prices"] = {"input": 0, "output": 0, "cache_write": 0}
    assert _candidate_prices(entry, Decimal(100))[0]["llm_cache_creation_input_tokens"]["credits_per_unit"] == "0"
    entry["prices"] = {"input": 0, "output": 0, "tier": "unknown"}
    assert _candidate_prices(entry, Decimal(100)) == ({}, {"chat": "invalid_context_tiers"}, False)


@pytest.mark.parametrize(("extension", "issue"), [
    ({"context_over_200k": {"input": "2.5", "output": 10}}, "unknown_context_threshold"),
    ({"input": {"base": "1.25", "over_200k": "2.5"}}, "tiered_cost"),
    ({"cache_write": [{"up_to": 200000, "price": "2.50"}]}, "tiered_cost"),
    ({"tiers": [{"tier": {"type": "context", "size": 272000}, "input": 2}]}, "invalid_context_tiers"),
    ({"tiers": [{"tier": {"type": "region", "size": 272000}, "input": 2, "output": 3}]}, "invalid_context_tiers"),
    ({"tiers": [{"tier": {"type": "context", "size": True}, "input": 2, "output": 3}]}, "invalid_context_tiers"),
    ({"tiers": [{"tier": {"size": 272000}, "input": 2, "output": 3}] * 2}, "conflicting_context_tiers"),
    ({"tiers": [{"tier": {"size": 272000}, "input": 2, "output": 3}],
      "context_over_200k": {"input": 4, "output": 3}}, "conflicting_context_tiers"),
    ({"tiers": [{"tier": {"size": 272000}, "input": "0.0000001", "output": 3}]}, "precision_overflow"),
    ({"tiers": [{"tier": {"size": 272000}, "input": 2, "output": 3, "cache_read": 1}]}, "missing_cost"),
])
def test_ambiguous_or_inexact_tiers_are_not_flattened(extension, issue):
    entry = {"prices": {"input": "1.25", "output": 10, **extension}, "capabilities": ["chat"]}
    prices, issues, available = _candidate_prices(entry, Decimal(100))
    assert not available and issue in issues.values()
    assert prices == {}


def test_multiple_context_tiers_sort_by_threshold_and_legacy_projection_is_not_duplicated():
    cost = {"input": "8", "output": 40, "cache_read": "0.4", "cache_write": 10, "input_audio": 8,
            "tiers": [{"tier": {"type": "context", "size": 272000}, "input": 16, "output": 60,
                       "cache_read": "0.8", "cache_write": 20},
                      {"tier": {"type": "context", "size": 200000}, "input": 12, "output": 50}],
            "context_over_200k": {"input": "16.00", "output": "60", "cache_read": "0.80", "cache_write": 20}}
    prices, issues, available = _candidate_prices({"prices": cost, "capabilities": ["chat"]}, Decimal(100))
    assert available and issues == {"input_audio": "unsupported_cost_dimension"}
    assert prices["llm_input_tokens"]["context_tiers"] == [
        {"above_tokens": 200000, "credits_per_unit": "1200"}, {"above_tokens": 272000, "credits_per_unit": "1600"}]
    assert prices["llm_cached_input_tokens"]["context_tiers"] == [{"above_tokens": 272000, "credits_per_unit": "80"}]


def test_unknown_cost_schema_not_misreported_as_tiered():
    entry = {"prices": {"input": 0.3, "output": 0.5, "currency_unit": "per_request"}, "capabilities": ["chat"]}
    assert _candidate_prices(entry, Decimal(100)) == ({}, {"chat": "unsupported_price_schema"}, False)


def test_canonical_identity_requires_explicit_namespace_or_exact_official_mapping():
    body = {"openai": {"models": {"m": {}, "M": {}, "m-2026-12": {}}}}
    assert _canonical_id(body, "router", "m", {}) is None
    assert _canonical_id(body, "router", "openai/m-similar", {}) is None
    assert _canonical_id(body, "router", "openai/m", {}) == _canonical_id(body, "openai", "m", {})
    assert _canonical_id(body, "router", "openai/M", {}) != _canonical_id(body, "openai", "m", {})
    assert _canonical_id(body, "router", "m-alias", {"canonical_model_id": "lab/m"}) == "lab/m"
