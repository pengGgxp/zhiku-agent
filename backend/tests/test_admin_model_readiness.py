"""用隔离数据库、真实管理员鉴权和统一计费函数验证后台模型读写。"""

from datetime import timedelta
from uuid import UUID, uuid4

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine, event, select

from app import main
from app.model_catalog import providers
from app.billing.catalog_prices import CHAT, resolve_mapping_cost, resolve_model_quote
from app.identity import auth
from app.infra.db import Base, Session
from app.model_catalog.providers import _encrypt_api_key
from app.models import CatalogModel, LoginSession, ModelConnection, SiteAuditEvent, SiteModelProvider, User, UserModelPolicy

URL = "/site/admin/unified-models"
CAPS = ["chat", "image_generation", "image_edit", "embedding", "rerank"]
SPEC = "1024x1024:standard"
OTHER_SPEC = "1024x1024:high"


@pytest.fixture
def admin_api(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'readiness.db'}")
    Base.metadata.create_all(engine)

    def database():
        with Session(engine) as db:
            yield db

    monkeypatch.setitem(main.app.dependency_overrides, main.get_db, database)
    clients = [TestClient(main.app, headers={"X-RAG-Request": "1"}) for _ in range(3)]
    try:
        with Session(engine) as db:
            for is_admin, client in zip((True, False), clients):
                actor = User(email=f"{uuid4().hex}@example.test", name="管理员测试", is_site_admin=is_admin)
                db.add(actor)
                db.flush()
                raw = uuid4().hex
                db.add(LoginSession(token_hash=auth.digest(raw), user_id=actor.id, csrf_token="isolated-csrf",
                                    expires_at=auth.now() + timedelta(hours=1)))
                client.cookies.set(auth.COOKIE, raw)
                client.headers["X-CSRF-Token"] = "isolated-csrf"
                if not is_admin:
                    db.add(UserModelPolicy(user_id=actor.id, available_models=[], billing_multiplier_percent=400))
            db.commit()
        yield clients, engine
    finally:
        for client in clients:
            client.close()
        engine.dispose()


def fixed(unit, credits, size=1, *, enabled=True):
    return {"unit": unit, "unit_size": size, "credits_per_unit": credits, "enabled": enabled}


def spec_prices(*specs):
    return {"unit": "spec", "unit_size": 1, "specs": [
        {"key": key, "unit_size": size, "credits_per_unit": price} for key, size, price in specs]}


def chat_prices(credits="2"):
    return {key: {"capability": key, **fixed("tokens", credits, 1000)} for key in CHAT}


def model(db, name, caps, *, prices=None, costs=None, sales=1):
    row = CatalogModel(name=name, capabilities=caps, prices=prices or {}, cost_prices=costs or {}, sales_multiplier=sales)
    db.add(row)
    db.flush()
    return row


def connection(db, name, factor=1, *, credential=None, **kwargs):
    row = ModelConnection(name=name, base_url="https://not-a-real-supplier.invalid", api_protocol="custom",
                          encrypted_api_key=_encrypt_api_key("secret-isolated-key") if credential is None else credential,
                          default_multiplier=factor, **kwargs)
    db.add(row)
    db.flush()
    return row


def line(db, row, conn, **kwargs):
    key = uuid4().hex
    mapping = SiteModelProvider(catalog_model=row, connection_id=conn.id, model=key, name=conn.name, key=key,
                                enabled=kwargs.pop("enabled", True), published=kwargs.pop("published", True), **kwargs)
    db.add(mapping)
    db.flush()
    return mapping


def rows(payload):
    return {(item["capability"], item["dimension"], item["spec_key"]): item for item in payload["pricing_comparison"]}


def get_json(response, status=200):
    assert response.status_code == status, response.text
    return response.json()


def test_batched_readiness_filters_before_pagination_and_never_exposes_credentials(admin_api, monkeypatch):
    (admin, normal, anonymous), engine = admin_api
    with Session(engine) as db:
        conn = connection(db, "可用供应商")
        no_key = connection(db, "没有凭据", credential="")
        bad_key = connection(db, "不可解凭据", credential="bad-ciphertext")
        disabled = connection(db, "停用", enabled=False)
        archived = connection(db, "归档", deleted_at=auth.now())
        good = model(db, "01 可用", ["rerank"], prices={"rerank": fixed("free", "0")})
        partial = model(db, "02 部分", ["chat", "embedding"], prices=chat_prices())
        missing = model(db, "03 无可用线路", ["rerank"], prices={"rerank": fixed("requests", "1")})
        private = model(db, "04 私有", ["chat"], prices=chat_prices())
        empty = model(db, "05 空", ["embedding"])
        wrong = model(db, "06 能力缺设置", ["embedding"], prices={"embedding": fixed("requests", "1")})
        line(db, good, conn)
        line(db, partial, conn, embedding_dimension=1024, embedding_revision="test-1")
        line(db, missing, bad_key, priority=80)
        line(db, missing, no_key, priority=70)
        line(db, missing, disabled, priority=90)
        line(db, missing, conn, enabled=False, priority=60)
        line(db, missing, conn, deleted_at=auth.now())
        line(db, missing, archived)
        line(db, private, conn, published=False)
        line(db, wrong, conn)
        db.commit()
        good_id, partial_id, missing_id, private_id, empty_id, wrong_id = (
            str(row.id) for row in (good, partial, missing, private, empty, wrong))

    reads, decryptions = [], []

    def count_queries(_conn, _cursor, statement, _params, _context, _many):
        if statement.lstrip().upper().startswith("SELECT"):
            reads.append(statement)

    decrypt = providers._decrypt_api_key

    def count_decrypt(value):
        decryptions.append(value)
        return decrypt(value)

    monkeypatch.setattr(providers, "_decrypt_api_key", count_decrypt)
    event.listen(engine, "before_cursor_execute", count_queries)
    result = get_json(admin.get(URL))
    # 3 次鉴权 + 总数/页各一次 + 一次批量关联；不按模型、线路或供应商查询。
    assert len(reads) == 6
    assert len(decryptions) == 2
    event.remove(engine, "before_cursor_execute", count_queries)

    summaries = {row["id"]: row["readiness"] for row in result["items"]}
    assert [summary["status"] for summary in summaries.values()] == ["ready", "partial", *(["blocked"] * 4)]
    assert summaries[partial_id]["capabilities"] == [
        {"capability": "chat", "status": "ready", "reason": None, "ready_line_count": 1},
        {"capability": "embedding", "status": "blocked", "reason": "pricing_unconfigured", "ready_line_count": 0}]
    assert summaries[private_id]["capabilities"][0]["reason"] == "not_published"
    assert summaries[empty_id]["capabilities"][0]["reason"] == "no_line"
    assert summaries[wrong_id]["capabilities"][0]["reason"] == "capability_unconfigured"

    filtered = get_json(admin.get(URL, params={"readiness": "attention", "limit": 1, "offset": 1}))
    assert filtered["total"] == 5 and filtered["items"][0]["id"] == missing_id
    assert "attention_total" not in result
    descending = get_json(admin.get(URL, params={"include_attention": True, "order": "desc", "limit": 1, "offset": 1}))
    assert descending["items"][0]["id"] == empty_id
    assert descending["attention_total"] == 5 and descending["total"] == 6
    ready = get_json(admin.get(URL, params={"include_attention": True, "capability": "rerank", "readiness": "ready"}))
    assert ready["attention_total"] == 1 and ready["total"] == 1
    get_json(admin.get(URL, params={"order": "invalid"}), 422)
    filtered = get_json(admin.get(URL, params={"readiness": "partial", "q": "部分", "capability": "embedding"}))
    assert filtered["total"] == 1 and filtered["items"][0]["id"] == partial_id
    assert get_json(admin.get(URL, params={"readiness": "ready"}))["items"][0]["id"] == good_id
    get_json(admin.get(URL, params={"readiness": "invalid"}), 422)
    for path in (URL, f"{URL}/{missing_id}"):
        get_json(normal.get(path), 403)
        get_json(anonymous.get(path), 401)
    for operation in ("price-preview", "price-apply"):
        get_json(normal.post(f"{URL}/{missing_id}/{operation}", json={}), 403)
        get_json(anonymous.post(f"{URL}/{missing_id}/{operation}", json={}), 401)
    public_response = normal.get("/models")
    public = get_json(public_response)
    assert {row["id"]: row["capabilities"] for row in public["models"]} == {
        good_id: ["rerank"], partial_id: ["chat"],
    }
    public_chat = next(row for row in public["models"] if row["id"] == partial_id)
    assert public_chat["prices"]["chat"]["input_tokens"]["credits_per_unit"] == "8"
    assert public["default_model_id"] is None
    assert all(value not in public_response.text for value in ("secret-isolated-key", "not-a-real-supplier"))

    response = admin.get(f"{URL}/{missing_id}")
    detail = get_json(response)
    assert detail["readiness"] == summaries[missing_id]
    assert [row["capabilities"][0]["reason"] for row in detail["lines"]] == [
        "connection_disabled", "service_not_ready", "service_not_ready", "line_disabled"]
    assert all(secret not in response.text for secret in ("secret-isolated-key", "bad-ciphertext", "not-a-real-supplier"))
    assert rows(get_json(admin.get(f"{URL}/{empty_id}")))["embedding", None, None]["lines"] == []


def test_comparison_matches_current_charge_dimensions_sources_and_specifications(admin_api):
    (admin, _, _), engine = admin_api
    with Session(engine) as db:
        prices = {**chat_prices(), "image_generation": spec_prices((SPEC, 1, "3"), (OTHER_SPEC, 1, "5")),
                  "image_edit": fixed("images", "1.25"), "embedding": fixed("tokens", "5", 1000),
                  "rerank": fixed("requests", "0")}
        costs = {"llm_input_tokens": {"capability": "llm_input_tokens", **fixed("tokens", "3", 3000)},
                 "llm_cached_input_tokens": {"capability": "llm_cached_input_tokens", **fixed("tokens", "1", 1000, enabled=False)},
                 "embedding": fixed("requests", "1"), "image_generation": fixed("images", "1.6", 2),
                 "image_edit": spec_prices((SPEC, 1, "1"))}
        row = model(db, "混合模型", CAPS, prices=prices, costs=costs, sales=2)
        first = line(db, row, connection(db, "甲", 3), priority=90,
                     legacy_prices={"llm_input_tokens": fixed("tokens", "9", 1000)},
                     legacy_cost_prices={"llm_output_tokens": fixed("tokens", "1.25", 1000)},
                     image_config={"generate": True, "edit": True}, embedding_revision="test", embedding_dimension=8)
        other = line(db, row, connection(db, "乙", 7), priority=80, multiplier_override=0,
                     image_config={"generate": True, "edit": True, "specs": [
                         {"operation": "generate", "size": "1024x1024", "quality": "standard"},
                         {"operation": "generate", "size": "1024x1024", "quality": "high"}]},
                     embedding_revision="test", embedding_dimension=8)
        db.commit()
        url, first_id, other_id = f"{URL}/{row.id}", str(first.id), str(other.id)
        actual_cost = resolve_mapping_cost(db, first.id, "llm_input_tokens")
        actual_price = resolve_model_quote(db, None, row.id, "llm_input_tokens", context={}, mapping_id=first.id)

    detail = get_json(admin.get(url))
    assert detail["readiness"]["status"] == "ready"
    assert [s["ready_line_count"] for s in detail["readiness"]["capabilities"]] == [2] * 5
    table = rows(detail)
    line_input, zero_input = table["chat", "input_tokens", None]["lines"]
    assert (line_input["mapping_id"], zero_input["mapping_id"]) == (first_id, other_id)
    assert (line_input["current_sale"]["credits_per_unit"], line_input["current_sale_source"]) == (
        actual_price["credits_per_unit"], "legacy_mapping_sale")
    assert (line_input["cost"]["credits_per_unit"], line_input["cost"]["unit_size"], line_input["cost_source"]) == (
        actual_cost["cost_credits_per_unit"], actual_cost["cost_unit_size"], "catalog_cost")
    assert (line_input["cost_for_sale_unit"], line_input["gross_margin_credits"]) == ("3", "1")
    assert (zero_input["cost_for_sale_unit"], zero_input["cost_multiplier"], zero_input["cost_multiplier_source"]) == (
        "0", "0", "mapping_override")
    assert table["chat", "cached_input_tokens", None]["lines"][0]["comparison_status"] == "cost_missing"
    output = table["chat", "output_tokens", None]["lines"][0]
    assert (output["cost_source"], output["cost_multiplier"], output["gross_margin_credits"]) == (
        "legacy_mapping_cost", "1", "2.75")
    assert table["embedding", None, None]["lines"][0]["comparison_status"] == "unit_mismatch"
    assert table["embedding", None, None]["lines"][0]["gross_margin_credits"] is None
    assert table["rerank", None, None]["lines"][0]["gross_margin_credits"] == "0"
    assert table["image_generation", None, SPEC]["lines"][0]["cost_for_sale_unit"] == "2.4"
    assert table["image_generation", None, OTHER_SPEC]["lines"][0]["comparison_status"] == "spec_unsupported"
    assert table["image_generation", None, OTHER_SPEC]["lines"][1]["comparison_status"] == "comparable"
    assert table["image_edit", None, SPEC]["lines"][0]["gross_margin_credits"] == "-0.5"

    draft = {"version": 1, "sales_multiplier": "2", "prices": {
        **{cap: value for cap, value in detail["prices"].items() if cap != "chat"},
        "chat": detail["prices"]["chat"], "rerank": fixed("requests", "4")}}
    preview = get_json(admin.post(url + "/price-preview", json=draft))
    assert preview["requires_confirmation"] is True
    assert len(preview["legacy_conflicts"]) == 1
    rerank = rows(preview)["rerank", None, None]
    assert rerank["sale"]["credits_per_unit"] == "8"
    first_rate, zero_rate = rerank["lines"]
    assert (first_rate["cost"]["credits_per_unit"], first_rate["gross_margin_credits"]) == ("0", "8")
    assert first_rate["cost_changes_on_apply"] and first_rate["after_cost"]["credits_per_unit"] == "12"
    assert first_rate["after_gross_margin_credits"] == "-4" and not zero_rate["cost_changes_on_apply"]
    assert get_json(admin.get(url)) == detail
    get_json(admin.post(url + "/price-apply", json={**draft, "preview_token": preview["preview_token"]}), 409)
    draft["confirm_price_conflicts"] = True
    get_json(admin.post(url + "/price-apply", json={**draft, "preview_token": preview["preview_token"]}))
    stored = get_json(admin.get(url))
    assert stored["version"] == 2 and stored["cost_prices"] == detail["cost_prices"]
    assert rows(stored)["chat", "input_tokens", None]["lines"][0]["current_sale_source"] == "catalog_model"


def test_image_readiness_requires_a_sale_for_the_configured_default_spec(admin_api):
    (admin, _, _), engine = admin_api
    with Session(engine) as db:
        row = model(db, "缺默认规格价", ["image_generation"], prices={
            "image_generation": spec_prices((OTHER_SPEC, 1, "5"))})
        line(db, row, connection(db, "图片供应商"), image_config={"generate": True, "specs": [
            {"operation": "generate", "size": "1024x1024", "quality": "standard"},
            {"operation": "generate", "size": "1024x1024", "quality": "high"}]})
        db.commit()
        url = f"{URL}/{row.id}"

    detail = get_json(admin.get(url))
    assert detail["readiness"]["capabilities"][0]["reason"] == "pricing_unconfigured"
    table = rows(detail)
    assert table["image_generation", None, SPEC]["sale"] is None
    assert table["image_generation", None, SPEC]["lines"][0]["comparison_status"] == "sale_missing"
    assert table["image_generation", None, OTHER_SPEC]["sale"]["credits_per_unit"] == "5"


@pytest.mark.parametrize("change", ["draft", "model_version", "mapping_version", "connection_version", "new_line", "removed_line", "empty_token"])
def test_non_conflict_apply_checks_every_supplied_token_and_retains_no_token_compatibility(admin_api, change):
    (admin, _, _), engine = admin_api
    with Session(engine) as db:
        row = model(db, "重排模型", ["rerank"], prices={"rerank": fixed("requests", "1")})
        conn = connection(db, "线路供应商")
        mapping = line(db, row, conn)
        db.commit()
        row_id, mapping_id, conn_id = row.id, mapping.id, conn.id

    url = f"{URL}/{row_id}"
    draft = {"version": 1, "prices": {"rerank": fixed("requests", "2")}, "sales_multiplier": "1"}
    preview = get_json(admin.post(url + "/price-preview", json=draft))
    assert preview["requires_confirmation"] is False
    draft["preview_token"] = preview["preview_token"]

    with Session(engine) as db:
        if change == "model_version":
            db.get(CatalogModel, row_id).version += 1
            # 即使客户端带上当前的版本号，旧令牌也不能确认新版本。
            draft["version"] = 2
        elif change == "mapping_version":
            db.get(SiteModelProvider, mapping_id).version += 1
        elif change == "connection_version":
            db.get(ModelConnection, conn_id).version += 1
        elif change == "new_line":
            line(db, db.get(CatalogModel, row_id), db.get(ModelConnection, conn_id))
        elif change == "removed_line":
            db.get(SiteModelProvider, mapping_id).deleted_at = auth.now()
        elif change == "draft":
            draft["sales_multiplier"] = "3"
        elif change == "empty_token":
            draft["preview_token"] = ""
        db.commit()

    get_json(admin.post(url + "/price-apply", json=draft), 409)
    stored = get_json(admin.get(url))
    assert stored["prices"]["rerank"]["credits_per_unit"] == "1"
    with Session(engine) as db:
        assert db.scalars(select(SiteAuditEvent)).all() == []
    if change == "draft":
        draft["preview_token"] = get_json(admin.post(url + "/price-preview", json=draft))["preview_token"]
    elif change == "empty_token":
        draft.pop("preview_token")
    else:
        draft["preview_token"] = None
    applied = get_json(admin.post(url + "/price-apply", json=draft))
    assert UUID(applied["id"]) == row_id and applied["version"] == draft["version"] + 1
