"""隔离验证音频模型管理、线路、价格快照与结算。"""
from decimal import Decimal
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.billing.audio import measured_units, reserve_audio, settle_audio
from app.billing.admin_usage import reconcile, usage_totals
from app.audio.tools import AudioQuery, audio_models
from app.billing.model_usage import settle_pending
from app.models import CatalogModel, CreditLedgerEntry, UsageEvent, UserCreditAccount
from test_auth import accounts
from test_shared_providers import setup_site


def rate(*rows):
    return {"unit": "spec", "specs": [{"key": key, "unit_size": size, "credits_per_unit": value}
                                      for key, size, value in rows]}


@pytest.fixture
def audio(accounts, monkeypatch):
    client, db, session = setup_site(accounts, monkeypatch)
    uid = UUID(session["user"]["id"])
    prices = {"speech_synthesis": rate(("input:tokens", 1000, "1"), ("output:tokens", 1000, "2")),
              "audio_separation": rate(("tracks:ms", 60000, "4")),
              "music_generation": rate(("plain:songs", 1, "2"), ("reference:songs", 1, "4")),
              "voice_design": rate(("created:voices", 1, "0")),
              "speech_recognition": rate(("call:requests", 1, "1"), ("input:characters", 10000, "2"))}
    result = client.post("/site/admin/unified-models", json={"name": "测试音频", "model_key": "demo-audio",
        "capabilities": [*prices, "audio_edit"], "prices": prices, "sales_multiplier": "1.5",
        "cost_prices": {"audio_separation": rate(("tracks:ms", 1000, "0.01"))}})
    assert result.status_code == 201, result.text
    model = UUID(result.json()["id"])
    connection = client.post("/site/admin/model-connections", json={"name": "测试连接",
        "api_protocol": "custom", "base_url": "https://audio.example", "api_key": "secret"}).json()
    line = {"name": "测试线路", "model": "upstream", "model_id": str(model), "enabled": True,
        "published": True, "connection_id": connection["id"], "connection_version": connection["version"]}
    assert client.post("/site/admin/llm-providers", json=line).status_code == 422
    result = client.post("/site/admin/llm-providers", json={**line, "technical_parameters": {
        "audio": {"protocol": "bailian_audio", "max_references": 3}}})
    assert result.status_code == 201, result.text
    return client, db, uid, model


def test_directory_and_frozen_prices(audio):
    client, db, uid, model = audio
    public = client.get("/models").json()["models"][0]
    assert audio_models(db, SimpleNamespace(user_id=uid), AudioQuery())["models"] == [public]
    assert public["audio"]["speech_synthesis"]["max_references"] == 3
    assert "audio_edit" not in public["capabilities"]
    assert "secret" not in str(public) and "upstream" not in str(public)
    usage = {"input:tokens": 800, "output:tokens": 1200}
    request = uuid4()
    balance = db.get(UserCreditAccount, uid).balance
    for _ in range(2):
        reserve_audio(db, uid, uid, request, model, "speech_synthesis", usage)
    assert db.get(UserCreditAccount, uid).balance == balance - Decimal("4.8")
    db.get(CatalogModel, model).sales_multiplier = Decimal(5)
    db.commit()
    for _ in range(2):
        assert settle_audio(db, uid, request, usage) == Decimal("4.8")
    assert db.get(UserCreditAccount, uid).balance == balance - Decimal("4.8")
    assert len(db.scalars(select(UsageEvent)).all()) == 2
    overall, grouped = usage_totals(db, group_models=True)
    assert overall["model_calls"] == grouped[model].read()["model_calls"] == 1
    assert {row[0] for row in reconcile(db, db.scalars(select(UsageEvent)).all()).values()} == {"settled"}
    assert client.get("/usage").json()["usage"]["units"]["speech_synthesis:input:tokens"]["units"] == 800
    ledger = client.get("/usage/ledger?capability=speech_synthesis:input:tokens").json()
    assert ledger["total"] == 1
    assert ledger["items"][0]["metadata"] == {"capability": "speech_synthesis", "meters": usage}
    assert client.get("/usage/ledger?capability=speech_synthesis:input:ms").json()["total"] == 0
    assert len(db.scalars(select(CreditLedgerEntry).where(CreditLedgerEntry.kind == "usage_settlement")).all()) == 1
    with pytest.raises(HTTPException, match="409"):
        settle_audio(db, uid, request, {})


@pytest.mark.parametrize("pending", [False, True])
def test_independent_audio_cost(audio, pending):
    client, db, uid, model = audio
    catalog = db.get(CatalogModel, model)
    catalog.cost_prices = {"speech_recognition": rate(("input:ms", 60000, "2"))}
    account = db.get(UserCreditAccount, uid)
    account.balance = 1 if pending else 10
    db.commit()
    request = uuid4()
    sale = {"input:characters": 1000, "call:requests": 1}
    usage = {**sale, "input:ms": 45000}
    reserve_audio(db, uid, uid, request, model, "speech_recognition", None if pending else usage)
    catalog.cost_prices = {"speech_recognition": rate(("input:ms", 60000, "99"))}
    db.commit()
    for _ in range(2):
        assert settle_audio(db, uid, request, usage) == Decimal("1.8")
    if pending:
        assert usage_totals(db)[0]["pending_events"] == 3
        account.balance = 10
        db.commit()
        settle_pending(db, uid)
    assert account.balance == Decimal("8.2")
    totals = usage_totals(db)[0]
    assert totals["model_calls"] == 1
    assert totals["covered_cost_credits"] == "1.5"
    assert totals["covered_gross_margin_credits"] == "0.3"
    assert set(client.get("/usage").json()["usage"]["units"]) == {f"speech_recognition:{key}" for key in sale}
    entries = client.get("/usage/ledger?capability=speech_recognition").json()["items"]
    assert [row["metadata"]["meters"] for row in entries] == [sale]


@pytest.mark.parametrize("cost_key,expected_margin", [("input:ms", None), ("call:requests", "0.8")])
def test_audio_cost_coverage(audio, cost_key, expected_margin):
    _, db, uid, model = audio
    db.get(CatalogModel, model).cost_prices = {"speech_recognition": rate((cost_key, 1, "1"))}
    db.commit()
    request = uuid4()
    usage = {"input:characters": 1000, "call:requests": 1}
    reserve_audio(db, uid, uid, request, model, "speech_recognition", usage)
    assert settle_audio(db, uid, request, usage) == Decimal("1.8")
    assert usage_totals(db)[0]["covered_gross_margin_credits"] == expected_margin


@pytest.mark.parametrize("capability,usage,expected", [
    ("audio_separation", measured_units({}, track_ms=[15000, 30000]), "4.5"),
    ("music_generation", measured_units({"songs": 1}, reference=True), "6"),
    ("music_generation", measured_units({"songs": 1}), "3"),
    ("voice_design", {"created:voices": 1}, "0"),
    ("speech_recognition", {"input:characters": 1000, "call:requests": 1}, "1.8"),
])
def test_meters(audio, capability, usage, expected):
    _, db, uid, model = audio
    request = uuid4()
    reserve_audio(db, uid, uid, request, model, capability, usage)
    assert settle_audio(db, uid, request, usage) == Decimal(expected)
    if capability == "audio_separation":
        assert Decimal(db.scalar(select(UsageEvent)).policy_snapshot["cost_credits"]) == Decimal("0.45")


def test_partial_and_debt(audio):
    _, db, uid, model = audio
    account = db.get(UserCreditAccount, uid)
    account.balance = 6
    db.commit()
    with pytest.raises(HTTPException, match="402"):
        reserve_audio(db, uid, uid, uuid4(), model, "music_generation", {"plain:songs": 3})
    request = uuid4()
    reserve_audio(db, uid, uid, request, model, "music_generation", {"plain:songs": 2})
    assert settle_audio(db, uid, request, {"plain:songs": 1}) == 3
    assert account.balance == 3
    request = uuid4()
    reserve_audio(db, uid, uid, request, model, "music_generation")
    assert account.balance == 2
    assert settle_audio(db, uid, request, {"reference:songs": 1}) == 6
    events = db.scalars(select(UsageEvent).where(UsageEvent.request_id == request)).all()
    assert reconcile(db, events)[events[0].id][0] == "pending"
    with pytest.raises(HTTPException, match="402"):
        settle_pending(db, uid)
    account.balance = 10
    db.commit()
    settle_pending(db, uid)
    settle_pending(db, uid)
    assert account.balance == 4
    assert reconcile(db, events)[events[0].id][0] == "settled"
