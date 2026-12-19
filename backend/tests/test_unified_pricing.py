"""验证统一售价、遗留确认和隔离数据库迁移。"""
import importlib.util
import json
from decimal import Decimal
from pathlib import Path
from uuid import uuid4

from alembic.migration import MigrationContext
from alembic.operations import Operations
from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import select, text
from sqlalchemy.orm import Session

from app.billing import model_usage, unified_models, workspace
from app.billing.catalog_prices import CHAT, public_prices, resolve_mapping_cost
from app.billing.credits import authorization_hold, ensure_account, settle_catalog_usage
from app.models import (CatalogModel, CreditLedgerEntry, LLMProviderConfig, ModelConnection,
                        SiteModelProvider, User, UserModelPolicy)
from test_auth_postgres import auth_postgres


def fixed(unit, credits, size=1):
    return {"unit": unit, "unit_size": size, "credits_per_unit": credits, "enabled": True}


def mapping(db, model, *, legacy=None, factor=1):
    conn = ModelConnection(name="供应商", base_url="https://example.invalid", encrypted_api_key="fixture",
                           default_multiplier=Decimal(factor))
    row = SiteModelProvider(catalog_model=model, name="线路", model="alias", key=uuid4().hex,
                            legacy_prices=legacy or {}, enabled=True)
    db.add(conn)
    db.flush()
    row.connection_id = conn.id
    db.add(row)
    db.flush()
    return row, conn


def account(db, credits=100):
    actor = User(email=f"{uuid4().hex}@example.com", name="计费验收")
    db.add(actor)
    db.flush()
    ensure_account(db, actor.id, initial=credits)
    return actor.id


def test_price_units_and_defaults():
    prices = unified_models.Prices.model_validate({"embedding": {"credits_per_unit": "0.04"},
        "rerank": {"credits_per_unit": "2"}, "image_edit": {"unit": "spec", "specs": [
            {"key": "1024x1024:standard", "credits_per_unit": "1.2500"}]}}).stored()
    assert (prices["embedding"]["unit"], prices["embedding"]["unit_size"]) == ("tokens", 1_000_000)
    assert prices["rerank"]["unit"] == "requests"
    assert prices["image_edit"]["specs"][0]["credits_per_unit"] == "1.2500"
    with pytest.raises(ValueError):
        unified_models.Prices.model_validate({"rerank": {"unit": "free", "credits_per_unit": 1}})


def test_manual_token_defaults_only_apply_when_unit_size_is_omitted():
    prices = unified_models.Prices.model_validate({"chat": {
        "input_tokens": {"credits_per_unit": "20"},
        "output_tokens": {"unit": "tokens", "unit_size": 1000, "credits_per_unit": "3.4"},
        "cache_creation_1h_input_tokens": {"unit": "tokens", "credits_per_unit": "0"},
    }, "embedding": {"unit_size": 1000, "credits_per_unit": "0.04"},
        "rerank": {"unit": "tokens", "credits_per_unit": "2"},
        "image_generation": {"credits_per_unit": "1.25"}}).stored()
    assert prices["llm_input_tokens"]["unit_size"] == 1_000_000
    assert prices["llm_output_tokens"]["unit_size"] == 1000 and prices["llm_output_tokens"]["credits_per_unit"] == "3.4"
    assert prices["llm_cache_creation_1h_input_tokens"]["unit_size"] == 1_000_000
    assert prices["embedding"]["unit_size"] == 1000 and prices["rerank"]["unit_size"] == 1_000_000
    assert prices["image_generation"]["unit_size"] == 1


def test_context_tiers_sort_and_validate_in_manual_and_legacy_schemas():
    from app.billing.pricing import ModelPrice, TemplatePrice

    tiers = [{"above_tokens": 272000, "credits_per_unit": "2.5011"}, {"above_tokens": 100000, "credits_per_unit": "0"}]
    price = {"unit": "tokens", "credits_per_unit": "1.25", "context_tiers": tiers}
    stored = unified_models.Prices.model_validate({"chat": {"output_tokens": price}}).stored()
    assert stored["llm_output_tokens"]["context_tiers"] == tiers[::-1]
    wire = unified_models.wire_prices(stored, Decimal("2.5"))
    assert wire["chat"]["output_tokens"]["context_tiers"] == [{"above_tokens": 100000, "credits_per_unit": "0"},
                                                           {"above_tokens": 272000, "credits_per_unit": "6.25275"}]
    legacy = {**price, "capability": "llm_output_tokens", "unit_size": 1000}
    assert ModelPrice.model_validate(legacy).context_tiers[-1].above_tokens == 272000
    with pytest.raises(ValueError):
        TemplatePrice.model_validate(legacy)
    with pytest.raises(ValueError):
        ModelPrice.model_validate({**legacy, "context_tiers": tiers[:1] * 2})
    with pytest.raises(ValueError):
        unified_models.Prices.model_validate({"embedding": price})


def test_catalog_usage_is_frozen_idempotent_and_preserves_pending(auth_postgres):
    with Session(auth_postgres) as db:
        actor = account(db, 5)
        db.add(UserModelPolicy(user_id=actor, billing_multiplier_percent=125))
        catalog = CatalogModel(name="Vector", capabilities=["embedding", "rerank"],
                               prices={"embedding": fixed("tokens", "2", 1000), "rerank": fixed("requests", "0.1")},
                               sales_multiplier=Decimal("2"))
        m, conn = mapping(db, catalog, factor=3)
        db.commit()
        request = uuid4()
        snapshot = workspace.operation_snapshot(db, actor, request, "embedding-1", capabilities=("embedding",),
                                                model_id=catalog.id, mapping_id=m.id)
        authorization_hold(db, actor, actor, request, 1)
        same_request_rerank = workspace.operation_snapshot(db, actor, request, "rerank-1", capabilities=("rerank",),
                                                            model_id=catalog.id, mapping_id=m.id)
        assert public_prices(catalog)["embedding"]["credits_per_unit"] == "4"
        assert resolve_mapping_cost(db, m.id, "embedding")["cost_credits_per_unit"] == "6"
        conn.default_multiplier = Decimal("7")
        catalog.prices = {"embedding": fixed("tokens", "9", 1000)}
        db.commit()
        event = settle_catalog_usage(db, actor, actor, request, "embedding", 2000, snapshot,
                                     f"{request}:embedding")
        rerank = settle_catalog_usage(db, actor, actor, request, "rerank", 1, same_request_rerank,
                                      f"{request}:rerank", hold=0)
        assert (event.credits, rerank.credits) == (Decimal("10"), Decimal("0.25"))
        assert event.policy_snapshot["cost_credits"] == "12"
        assert event.policy_snapshot["gross_margin_credits"] == "-2"
        assert model_usage.pending_credits(db, actor) == 10
        assert ensure_account(db, actor).balance == Decimal("4.75")
        assert settle_catalog_usage(db, actor, actor, request, "embedding", 2000, snapshot,
                                    f"{request}:embedding").id == event.id
        auth = select(CreditLedgerEntry).where(CreditLedgerEntry.account_id == actor)
        assert len(db.scalars(auth.where(CreditLedgerEntry.kind == "usage_hold_release")).all()) == 1


def test_chat_admission_keeps_frozen_sale_when_switching_cost_line(auth_postgres):
    with Session(auth_postgres) as db:
        actor = account(db)
        prices = {key: {"capability": key, **fixed("tokens", "1", 1000)} for key in CHAT}
        catalog = CatalogModel(name="Chat", capabilities=["chat"], prices=prices, sales_multiplier=Decimal("2"))
        first, _ = mapping(db, catalog, factor=3)
        backup, _ = mapping(db, catalog, factor=4)
        bindings = [LLMProviderConfig(account_id=actor, site_provider_id=m.id, key=uuid4().hex,
                    name="测试线路", base_url="", model="alias", encrypted_api_key="", enabled=True)
                    for m in (first, backup)]
        db.add_all(bindings)
        db.add(UserModelPolicy(user_id=actor, available_models=[str(catalog.id)]))
        db.commit()
        request = uuid4()
        root = workspace.operation_snapshot(db, actor, request, "model", capabilities=tuple(CHAT),
                                            provider_id=bindings[0].id, model_id=catalog.id)
        assert root.context["catalog_model_id"] == str(catalog.id)
        assert "cost_credits_per_unit" not in root.context["prices"]["llm_input_tokens"]
        catalog.sales_multiplier = Decimal("8")
        db.commit()
        attempt = workspace.operation_snapshot(db, actor, request, "model:0", capabilities=tuple(CHAT),
                                               provider_id=bindings[1].id, context=root.context)
        actual = attempt.context["prices"]["llm_input_tokens"]
        assert actual["credits_per_unit"] == "2" and actual["cost_credits_per_unit"] == "4"
        assert actual["mapping_id"] == str(backup.id)


def test_explicit_preview_token_resolves_chat_and_image_conflicts_together(auth_postgres, monkeypatch):
    monkeypatch.setattr(unified_models, "record", lambda *_args, **_kw: None)
    with Session(auth_postgres) as db:
        catalog = CatalogModel(name=f"Hybrid {uuid4()}", capabilities=["chat", "image_generation"], prices={})
        old = {key: fixed("tokens", "3", 1000) for key in CHAT}
        m, _ = mapping(db, catalog, legacy={**old, "image_generation": fixed("images", "4")})
        second, _ = mapping(db, catalog, legacy={**old, "image_generation": fixed("images", "5")})
        db.commit()
        app = FastAPI()
        app.include_router(unified_models.router)
        def database():
            with Session(auth_postgres) as session:
                yield session
        app.dependency_overrides[unified_models.get_db] = database
        app.dependency_overrides[unified_models.site_admin] = lambda: object()
        url = f"/site/admin/unified-models/{catalog.id}"
        payload = {"version": 1, "sales_multiplier": "2", "prices": {
            "chat": {field: fixed("tokens", "3", 1000) for field in CHAT.values()},
            "image_generation": fixed("images", "2.5")}}
        with TestClient(app) as client:
            listing = client.get("/site/admin/unified-models", params={"q": catalog.name, "capability": "image_generation"})
            assert listing.status_code == 200 and listing.json()["total"] == 1
            res = client.post(url + "/price-preview", json=payload)
            assert res.status_code == 200, res.text
            preview = res.json()
            assert preview["requires_confirmation"] and len(preview["legacy_conflicts"]) == 4
            assert {item["legacy_price"]["credits_per_unit"] for item in preview["legacy_conflicts"]
                    if item["kind"] == "image_generation"} == {"4", "5"}
            assert client.post(url + "/price-apply", json=payload).status_code == 409
            payload.update(confirm_price_conflicts=True, preview_token=preview["preview_token"])
            second.version += 1
            db.commit()
            assert client.post(url + "/price-apply", json=payload).status_code == 409
            payload["preview_token"] = client.post(url + "/price-preview", json=payload).json()["preview_token"]
            assert client.post(url + "/price-apply", json=payload).status_code == 200
            assert client.post(url + "/price-apply", json=payload).status_code == 409
        db.expire_all()
        assert not m.legacy_prices and not second.legacy_prices
        assert catalog.version == 2 and catalog.sales_multiplier == 2


def test_migration_backfills_old_prices_without_touching_tasks_and_guards_downgrade(auth_postgres):
    spec = importlib.util.spec_from_file_location("unified_migration", Path(__file__).parents[1] /
                                                  "alembic/versions/0089_unified_model_contract.py")
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    with auth_postgres.connect() as db, db.begin():
        schema = "core_migration_" + uuid4().hex
        db.execute(text(f"CREATE SCHEMA {schema}"))
        db.execute(text(f"SET LOCAL search_path TO {schema}, public"))
        statements = (
            "CREATE TABLE catalog_models(id uuid PRIMARY KEY, prices json NOT NULL)",
            "CREATE TABLE model_connections(id uuid PRIMARY KEY, default_multiplier numeric NOT NULL, api_protocol text NOT NULL, "
            "CONSTRAINT ck_model_connection_protocol CHECK(api_protocol IN ('chat_completions','responses','gemini','anthropic')))",
            "CREATE TABLE site_model_providers(id uuid PRIMARY KEY, model_id uuid REFERENCES catalog_models, "
            "connection_id uuid REFERENCES model_connections, supports_chat bool, multiplier_override numeric, image_config json)",
            "CREATE TABLE image_model_settings(id int PRIMARY KEY, generate_model_id uuid REFERENCES site_model_providers, "
            "edit_model_id uuid REFERENCES site_model_providers)",
            "CREATE TABLE image_tasks(id uuid PRIMARY KEY, model_id uuid REFERENCES site_model_providers, snapshot json)",
            "CREATE TABLE documents(id int, embedding vector(1024))", "CREATE TABLE chunks(id int, embedding vector(1024))",
            "CREATE TABLE query_traces(id int)", "CREATE TABLE ingestion_jobs(id int)",
            "CREATE TABLE llm_provider_configs(id uuid PRIMARY KEY, site_provider_id uuid REFERENCES site_model_providers)",
            "CREATE TABLE chat_messages(id int, provider_id uuid REFERENCES llm_provider_configs)",
            "CREATE TABLE usage_events(policy_snapshot json)", "CREATE TABLE billing_snapshots(context json)",
            "CREATE TABLE model_usage_requests(billing_context json)",
        )
        for statement in statements:
            db.execute(text(statement))
        with Operations.context(MigrationContext.configure(db)):
            migration.upgrade()
            migration.downgrade()
        catalog, c1, c2, m1, m2, task = (uuid4() for _ in range(6))
        db.execute(text("INSERT INTO catalog_models VALUES (:id, CAST(:prices AS json))"),
                   {"id": catalog, "prices": json.dumps({"llm_input_tokens": fixed("tokens", 2, 1000)})})
        db.execute(text("INSERT INTO model_connections VALUES (:c1, 2, 'chat_completions'),(:c2, 3, 'chat_completions')"), {"c1": c1, "c2": c2})
        config = "{\"generate\":true,\"specs\":[{\"operation\":\"generate\",\"size\":\"1024x1024\",\"quality\":\"standard\",\"credits_per_image\":%s,\"cost_per_image\":2}]}"
        for mid, cid, image_rate in [(m1, c1, 4), (m2, c2, 6)]:
            db.execute(text("INSERT INTO site_model_providers VALUES (:id,:model,:conn,true,NULL,CAST(:config AS json))"),
                       {"id": mid, "model": catalog, "conn": cid, "config": config % image_rate})
        db.execute(text("INSERT INTO image_model_settings VALUES (1,:m1,NULL)"), {"m1": m1})
        db.execute(text("INSERT INTO image_tasks VALUES (:task,:m1,'{\"rate\":\"4\"}')"), {"m1": m1, "task": task})
        with Operations.context(MigrationContext.configure(db)):
            migration.upgrade()
            actual = db.execute(text("SELECT legacy_prices, legacy_cost_prices FROM site_model_providers WHERE id=:id"), {"id": m1}).one()
            assert Decimal(actual[0]["llm_input_tokens"]["credits_per_unit"]) == 4
            assert actual[0]["image_generation"]["specs"][0]["credits_per_unit"] == "4"
            assert actual[1]["image_generation"]["specs"][0]["credits_per_unit"] == "2"
            assert db.execute(text("SELECT generate_model_id, generate_legacy_mapping_id FROM image_model_settings")).one() == (catalog, m1)
            assert db.execute(text("SELECT model_id, snapshot FROM image_tasks")).one() == (m1, {"rate": "4"})
            migration.downgrade()
            assert db.scalar(text("SELECT generate_model_id FROM image_model_settings")) == m1
            migration.upgrade()
            db.execute(text("UPDATE catalog_models SET sales_multiplier=7 WHERE id=:id"), {"id": catalog})
            with pytest.raises(RuntimeError, match="无法无损降级"):
                migration.downgrade()
            assert db.scalar(text("SELECT sales_multiplier FROM catalog_models WHERE id=:id"), {"id": catalog}) == 7
        db.execute(text(f"DROP SCHEMA {schema} CASCADE"))
