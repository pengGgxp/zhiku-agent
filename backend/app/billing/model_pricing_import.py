"""分页浏览 models.dev，按标准身份关联并单项选用参数及售价。"""
import hashlib
import json
import re
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from fractions import Fraction
from uuid import UUID

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError

from app.billing.amounts import SCALE, decimal_string
from app.billing.calculator import package_read, reference_package
from app.billing.pricing import MAX_CONTEXT_THRESHOLD, MAX_CONTEXT_TIERS, settings_locked
from app.billing.unified_models import (CHAT_FIELDS, TOKEN_UNIT_SIZE, Capability, ModelKey, active_sources,
                                         raw_chat_price, read_model, wire_prices)
from app.identity.site_auth import site_admin
from app.infra.db import get_db
from app.model_catalog.parameters import TechnicalParameters
from app.models import CatalogModel, CatalogModelSource, SiteModelProvider
from app.operations.site_audit import record

SOURCE_URL = "https://models.dev/api.json"
SOURCE_NAME = "models.dev"
MAX_RATE = 2_147_483_647
_cache = None
CACHE_TTL = timedelta(minutes=10)
OFFICIAL_NAMESPACES = frozenset(("anthropic", "cohere", "deepseek", "google", "mistral", "openai", "perplexity", "xai", "zai"))
IDENTIFIER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]*$")
PRICE_FIELDS = {"input": "input_tokens", "output": "output_tokens", "cache_read": "cached_input_tokens",
                "cache_write": "cache_creation_input_tokens"}
# models.dev v1 单独计费的维度，并非普通文本输入输出的价格档位。
INDEPENDENT_COST_FIELDS = {"reasoning", "input_audio", "output_audio"}
TIER_COST_FIELDS = {"tiers", "tier", "context_over_200k"}

router = APIRouter(prefix="/site/admin/model-pricing/import", tags=["site-admin"])


class PreviewInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source_key: str | None = Field(default=None, min_length=1, max_length=500)
    catalog_model_id: UUID | None = None
    model_key: ModelKey | None = None
    refresh: bool = Field(default=False, strict=True)


class ApplyInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source_key: str = Field(min_length=1, max_length=500)
    catalog_model_id: UUID | None = None
    model_key: ModelKey | None = None
    preview_token: str = Field(pattern=r"^[a-f0-9]{64}\.[a-f0-9]{64}$")
    apply_parameters: bool = Field(strict=True)
    apply_prices: bool = Field(strict=True)
    allow_manual_parameters: bool = Field(default=False, strict=True)
    allow_manual_prices: bool = Field(default=False, strict=True)


def _error(status, code, message):
    return HTTPException(status, {"code": code, "message": message})


def _digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
                                     default=str).encode()).hexdigest()


def _source_info(*, fetched_at=None, version=None, cached=False, stale=False, error=None):
    fetched_at = fetched_at or datetime.now(timezone.utc)
    age = max(0, int((datetime.now(timezone.utc) - fetched_at).total_seconds()))
    return {"url": SOURCE_URL, "version": version, "fetched_at": fetched_at.isoformat(),
            "cached": cached, "stale": stale, "age_seconds": age, "error": error}


def _source_decimal(text):
    # 保留报价原文，浏览器不应经二进制浮点或尾零归一化再展示来源美元报价。
    return text


def _source_integer(text):
    return int(text) if len(text.lstrip("-")) <= 15 else text


def _fetch(*, refresh=False):
    global _cache
    cached = _cache
    if cached is not None and not refresh and datetime.now(timezone.utc) - cached["fetched_at"] < CACHE_TTL:
        return cached["body"], _source_info(fetched_at=cached["fetched_at"], version=cached["version"], cached=True)
    try:
        response = httpx.get(SOURCE_URL, timeout=20, follow_redirects=True)
        response.raise_for_status()
        body = response.json(parse_float=_source_decimal, parse_int=_source_integer, parse_constant=lambda value: value)
        if not isinstance(body, dict):
            raise ValueError("models.dev 返回格式不是对象")
        version = _digest(body)
        fetched_at = datetime.now(timezone.utc)
        _cache = {"body": body, "version": version, "fetched_at": fetched_at}
        return body, _source_info(fetched_at=fetched_at, version=version)
    except (httpx.HTTPError, ValueError, TypeError) as exc:
        if cached is not None and not refresh:
            return cached["body"], _source_info(fetched_at=cached["fetched_at"], version=cached["version"],
                                                cached=True, stale=True, error="source_unavailable")
        raise _error(503, "source_unavailable", "公开目录暂不可用，请稍后重试") from exc


def _cost(value):
    if value is None:
        return None, "missing_cost"
    if isinstance(value, (list, dict)):
        return None, "tiered_cost"
    try:
        result = Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None, "invalid_price"
    if not result.is_finite() or result < 0:
        return None, "invalid_price"
    return result, None


def _credits(cost, credits_per_yuan):
    # 套餐换算可能是循环小数；不用近似值表示售价，也不回退到千 Token。
    if not cost:
        return TOKEN_UNIT_SIZE, "0"
    if cost < Decimal("1e-12") or cost > MAX_RATE * SCALE:
        return None, None
    ticks = Fraction(cost) * Fraction(credits_per_yuan) * SCALE
    if ticks.denominator != 1 or ticks > MAX_RATE * SCALE:
        return None, None
    return TOKEN_UNIT_SIZE, decimal_string(Decimal(ticks.numerator) / SCALE)


def _dict(value):
    return value if isinstance(value, dict) else {}


def _iter_models(body):
    for provider_id, provider in body.items():
        if not isinstance(provider, dict) or not 0 < len(provider_id) <= 120 or ":" in provider_id:
            continue
        for model_id, model in _dict(provider.get("models")).items():
            if len(model_id) <= 300 and model_id.strip() and isinstance(model, dict):
                yield provider_id, provider, model_id, model


def _bounded_text(value, fallback, limit):
    return (value.strip()[:limit] if isinstance(value, str) and value.strip() else fallback[:limit])


def _canonical_id(body, provider_id, model_id, model):
    declared = model.get("canonical_model_id")
    if isinstance(declared, str) and len(declared) <= 300 and IDENTIFIER.fullmatch(declared) and "/" in declared:
        return declared
    if provider_id in OFFICIAL_NAMESPACES and IDENTIFIER.fullmatch(model_id):
        return f"{provider_id}/{model_id}" if len(provider_id) + len(model_id) < 300 else None
    # 聚合目录的命名空间只有精确命中官方供应商条目时才可用于自动去重。
    namespace, _, official_id = model_id.partition("/")
    if (namespace in OFFICIAL_NAMESPACES and IDENTIFIER.fullmatch(official_id)
            and isinstance(_dict(_dict(body.get(namespace)).get("models")).get(official_id), dict)):
        return model_id
    return None


def _suggested_key(provider_id, model_id, canonical_id):
    origin = (canonical_id or f"{provider_id}/{model_id}").lower()
    key = re.sub(r"[^a-z0-9._:/-]+", "-", origin).lstrip("._:/-")
    if key and key == origin and len(key) <= 200:
        return key
    return f"{key[:175] or 'models-dev'}-{_digest(origin)[:16]}"


def _technical_parameters(model):
    limits = _dict(model.get("limit"))
    modalities = _dict(model.get("modalities"))
    values = {
        "context_window": limits.get("context"), "max_input_tokens": limits.get("input"),
        "max_output_tokens": limits.get("output"), "input_modalities": modalities.get("input"),
        "output_modalities": modalities.get("output"), "supports_tools": model.get("tool_call"),
        "supports_reasoning": model.get("reasoning"), "supports_structured_output": model.get("structured_output"),
        "supports_temperature": model.get("temperature"), "supports_attachments": model.get("attachment"),
    }
    clean = {}
    for key, value in values.items():
        if value is None:
            continue
        try:
            clean[key] = getattr(TechnicalParameters.model_validate({key: value}), key)
        except ValidationError:
            continue
    if (context := clean.get("context_window")) is not None:
        for key in ("max_input_tokens", "max_output_tokens"):
            if clean.get(key, 0) > context:
                del clean[key]
    return clean


def _source_capabilities(model):
    kind = model.get("type") or model.get("mode")
    types = {"chat": "chat", "language": "chat", "language_model": "chat", "llm": "chat",
             "embedding": "embedding", "embeddings": "embedding", "rerank": "rerank", "reranking": "rerank",
             "image_generation": "image_generation", "image_edit": "image_edit"}
    if isinstance(kind, str) and kind in types:
        return [types[kind]]
    if kind is not None:
        return []
    modalities = _dict(model.get("modalities"))
    inputs, outputs = modalities.get("input"), modalities.get("output")
    if not isinstance(inputs, list) or not isinstance(outputs, list):
        return []
    if "text" in inputs and "text" in outputs:
        return ["chat"]
    if outputs == ["image"]:
        return [capability for modality, capability in (("text", "image_generation"), ("image", "image_edit"))
                if modality in inputs]
    return []


def _entry(body, provider_id, provider, model_id, model):
    canonical = _canonical_id(body, provider_id, model_id, model)
    parameters = _technical_parameters(model)
    capabilities = _source_capabilities(model)
    return {"source_key": f"{provider_id}:{model_id}", "source_model_id": model_id, "provider_id": provider_id,
            "provider_name": _bounded_text(provider.get("name"), provider_id, 120),
            "name": _bounded_text(model.get("name"), model_id, 120), "canonical_model_id": canonical,
            "model_key": _suggested_key(provider_id, model_id, canonical), "technical_parameters": parameters,
            "catalog_model_id": None, "prices": model.get("cost"), "currency": "USD", "unit": "per_1m_tokens",
            "last_updated": model.get("last_updated"), "release_date": model.get("release_date"),
            "capabilities": capabilities}


def _reference(db):
    package = reference_package(db)
    rate = Fraction(package.credits * 100, package.amount_fen)
    payload = package_read(package)
    fingerprint = _digest({"package": payload, "token_unit_size": TOKEN_UNIT_SIZE})
    return package, rate, payload, fingerprint


def _reference_read(rate, package_info, fingerprint):
    rate = Fraction(rate)
    display = Decimal(rate.numerator) / Decimal(rate.denominator)
    return {"credits_per_cny": decimal_string(display), "unit": "CNY", "usd_cny_rate": "1",
            "package": package_info, "fingerprint": fingerprint}


def _active_catalog():
    return select(CatalogModel).where(CatalogModel.retired_at.is_(None))


def _sources(keys):
    return (select(CatalogModelSource).join(CatalogModel).where(CatalogModelSource.source == SOURCE_NAME,
            CatalogModelSource.source_key.in_(keys), CatalogModelSource.retired_at.is_(None),
            CatalogModel.retired_at.is_(None)))


@router.get("/models.dev")
def directory(q: str = Query("", max_length=200), provider: str = Query("", max_length=120),
              capability: Capability | None = None, limit: int = Query(50, ge=1, le=100),
              offset: int = Query(0, ge=0), refresh: bool = False, db=Depends(get_db), actor=Depends(site_admin)):
    body, source = _fetch(refresh=refresh)
    search = q.strip().casefold()
    supplier = provider.strip().casefold()
    groups = {}
    for pid, provider, mid, model in _iter_models(body):
        canonical = _canonical_id(body, pid, mid, model)
        groups.setdefault((canonical, "" if canonical else f"{pid}:{mid}"), []).append((pid, provider, mid, model))
    matches = []
    for (canonical, _), group in groups.items():
        matched = {(pid, mid) for pid, p, mid, model in group
                   if _matches_source(pid, p, mid, model, canonical, search, supplier, capability)}
        if not matched:
            continue
        # 厂商/能力筛选优先展示满足条件的来源；仅按名称或别名搜索时仍优先官方来源。
        group.sort(key=lambda item: (bool(supplier or capability) and (item[0], item[2]) not in matched,
                                     item[0] not in OFFICIAL_NAMESPACES, item[0], item[2]))
        matches.append(group)
    matches.sort(key=lambda group: (str(group[0][3].get("name") or group[0][2]).casefold(), group[0][0], group[0][2]))
    items = []
    for group in matches[offset:offset + limit]:
        choices = [_entry(body, *item) for item in group]
        items.append({**choices[0], "sources": [_source_option(choice) for choice in choices]})
    if items:
        # 限制 IN 谓词大小，同时保留单个标准组选用任一来源的能力。
        source_keys = [choice["source_key"] for item in items for choice in item["sources"]]
        aliases = {row.source_key: str(row.model_id) for start in range(0, len(source_keys), 500)
                   for row in db.scalars(_sources(source_keys[start:start + 500]))}
        ids = {item["canonical_model_id"] for item in items if item["canonical_model_id"] is not None}
        canonicals = {row.canonical_model_id: str(row.id) for row in db.scalars(_active_catalog().where(
            CatalogModel.canonical_model_id.in_(ids)))} if ids else {}
        for item in items:
            linked = {aliases[choice["source_key"]] for choice in item["sources"] if choice["source_key"] in aliases}
            canonical_model = canonicals.get(item["canonical_model_id"])
            if canonical_model is not None:
                linked.add(canonical_model)
            # 旧配置的歧义不以来源顺序隐藏；分别检查来源才能确认实际关联。
            item["catalog_model_id"] = next(iter(linked)) if len(linked) == 1 else None
    return {"source": source, "items": items, "total": len(matches), "limit": limit, "offset": offset}


def _source_option(choice):
    return {key: choice[key] for key in ("source_key", "source_model_id", "provider_id", "provider_name", "name")}


def _matches_source(pid, provider, mid, model, canonical, search, supplier, capability):
    provider_labels = (pid, str(provider.get("name") or ""))
    search_labels = (*provider_labels, mid, str(model.get("name") or ""), canonical or "")
    return ((not search or any(search in label.casefold() for label in search_labels))
            and (not supplier or any(supplier in label.casefold() for label in provider_labels))
            and (capability is None or capability in _source_capabilities(model)))


def _find_entry(body, source_key):
    provider_id, separator, model_id = source_key.partition(":")
    provider = _dict(body.get(provider_id))
    model = _dict(provider.get("models")).get(model_id)
    if not separator or not 0 < len(provider_id) <= 120 or not 0 < len(model_id) <= 300 or not isinstance(model, dict):
        raise _error(404, "source_not_found", "此条目已不在公开目录中")
    return _entry(body, provider_id, provider, model_id, model)


def _trusted_source_keys(body, canonical):
    if not canonical:
        return []
    return [f"{pid}:{mid}" for pid, _, mid, model in _iter_models(body)
            if _canonical_id(body, pid, mid, model) == canonical]


def _resolve_identity(db, entry, selected_id, requested_key, trusted_keys):
    """只信任既有来源关联和规范身份；相似名称或裸 ID 仅供人工确认。"""
    alias = db.scalar(_sources([entry["source_key"]]))
    canonical = entry["canonical_model_id"]
    key = requested_key or entry["model_key"]
    chosen = db.scalar(_active_catalog().where(CatalogModel.id == selected_id)) if selected_id else None
    if selected_id and chosen is None:
        raise _error(404, "model_not_found", "标准模型不存在或已退役")
    canonical_row = (db.scalar(_active_catalog().where(CatalogModel.canonical_model_id == canonical))
                     if canonical is not None else None)
    if alias is not None:
        bound = db.get(CatalogModel, alias.model_id, populate_existing=True)
        if ((chosen is not None and chosen.id != bound.id) or requested_key not in (None, bound.model_key)
                or (canonical_row is not None and canonical_row.id != bound.id)
                or (canonical is not None and bound.canonical_model_id not in (None, canonical))):
            raise _error(409, "identity_conflict", "此公开来源已关联另一个标准模型")
        return "existing", bound, alias, []
    if trusted_keys:
        trusted_ids = {row.model_id for start in range(0, len(trusted_keys), 500)
                       for row in db.scalars(_sources(trusted_keys[start:start + 500]))}
        if canonical_row is not None:
            trusted_ids.add(canonical_row.id)
        if len(trusted_ids) > 1:
            # 不能让两个存量模型因一次公开来源导入被静默合并或重新绑定。
            raise _error(409, "identity_conflict", "同一规范模型已有多个历史配置，请先检查关联")
        if trusted_ids and canonical_row is None:
            canonical_row = db.get(CatalogModel, next(iter(trusted_ids)), populate_existing=True)
    if canonical_row is not None:
        if (canonical_row.canonical_model_id not in (None, canonical)
                or selected_id is not None and selected_id != canonical_row.id
                or requested_key not in (None, canonical_row.model_key)):
            raise _error(409, "identity_conflict", "此规范模型已存在，请使用同一个标准模型")
        return "existing", canonical_row, None, []
    if chosen is not None:
        if (canonical is not None and chosen.canonical_model_id not in (None, canonical)
                or requested_key not in (None, chosen.model_key)):
            raise _error(409, "identity_conflict", "选中的标准模型与来源规范身份冲突")
        return "existing", chosen, None, []
    key_row = db.scalar(_active_catalog().where(CatalogModel.model_key == key))
    if requested_key is not None and key_row is not None:
        raise _error(409, "duplicate_model_key", "标准模型标识已存在，请使用已有模型或改用其他标识")
    if requested_key is not None:
        # 输入新标识是显式确认独立身份，不允许用它绕过已确认或规范身份冲突。
        return "new", None, None, []
    linked = (select(CatalogModelSource.model_id).where(CatalogModelSource.source == SOURCE_NAME,
              CatalogModelSource.retired_at.is_(None), or_(
                  CatalogModelSource.source_metadata["source_model_id"].as_string() == entry["source_model_id"],
                  CatalogModelSource.source_metadata["canonical_model_id"].as_string() == canonical
                  if canonical is not None else False)))
    candidates = db.scalars(_active_catalog().where(or_(CatalogModel.model_key == key,
        func.lower(CatalogModel.name) == entry["name"].lower(), CatalogModel.id.in_(linked)))
        .order_by(CatalogModel.name, CatalogModel.id).limit(50)).all()
    return ("ambiguous" if candidates else "new"), None, None, [
        {"id": str(row.id), "name": row.name, "model_key": row.model_key} for row in candidates]


def _chat_policy(prices):
    return {key: {"capability": key, "unit": price["unit"], "unit_size": price["unit_size"],
                   "credits_per_unit": (decimal_string(Decimal(str(price["credits_per_unit"])))
                                        if price.get("credits_per_unit") is not None else None),
                   "enabled": price.get("enabled", True),
                   **({"context_tiers": [{"above_tokens": tier["above_tokens"], "credits_per_unit": decimal_string(
                       Decimal(str(tier["credits_per_unit"])))} for tier in price["context_tiers"]]}
                      if price.get("context_tiers") else {})}
            for key in CHAT_FIELDS if (price := raw_chat_price(prices, key))}


def _replace_chat(prices, chat):
    return {**{key: value for key, value in prices.items() if key not in CHAT_FIELDS and key != "chat"}, **chat}


def _context_tiers(cost):
    """读取精确阈值，并校验旧字段只是在复制可识别的结构化档。"""
    rows = cost.get("tiers")
    compatibility = cost.get("context_over_200k")
    if cost.get("tier") is not None:
        return [], "invalid_context_tiers"
    if rows is None or rows == []:
        return [], "unknown_context_threshold" if compatibility is not None else None
    if not isinstance(rows, list) or len(rows) > MAX_CONTEXT_TIERS:
        return [], "invalid_context_tiers"
    result, seen = [], set()
    for row in rows:
        if not isinstance(row, dict) or set(row) - {"tier"} - PRICE_FIELDS.keys() - INDEPENDENT_COST_FIELDS:
            return [], "invalid_context_tiers"
        tier = row.get("tier")
        if not isinstance(tier, dict) or set(tier) - {"type", "size"} or tier.get("type", "context") != "context":
            return [], "invalid_context_tiers"
        threshold = tier.get("size")
        if type(threshold) is not int or not 0 <= threshold <= MAX_CONTEXT_THRESHOLD:
            return [], "invalid_context_tiers"
        if threshold in seen:
            return [], "conflicting_context_tiers"
        seen.add(threshold)
        rates = {key: value for key, value in row.items() if key != "tier"}
        if any(_cost(value)[1] for value in rates.values()) or not {"input", "output"} <= rates.keys():
            return [], "invalid_context_tiers"
        result.append({"above_tokens": threshold, "prices": rates})
    if compatibility is not None:
        # models.dev 的 v1 投影复制原始顺序中第一个达到 200K 的档位，而不是固定 200K。
        projected = next((row["prices"] for row in result if row["above_tokens"] >= 200_000), None)
        if (not isinstance(compatibility, dict) or projected is None or set(projected) != set(compatibility)
                or any(_cost(compatibility[key]) != _cost(value) for key, value in projected.items())):
            return [], "conflicting_context_tiers"
    return sorted(result, key=lambda row: row["above_tokens"]), None


def _candidate_prices(entry, rate, *, source_tiers=None):
    cost = entry["prices"]
    if "chat" not in entry["capabilities"]:
        return {}, {"chat": "unsupported_chat"}, False
    if not isinstance(cost, dict):
        return {}, {"chat": _cost(cost)[1] or "invalid_price"}, False
    if set(cost) - PRICE_FIELDS.keys() - INDEPENDENT_COST_FIELDS - TIER_COST_FIELDS:
        # 未知字段可能改变文本价格，不能假设与基础价无关。
        return {}, {"chat": "unsupported_price_schema"}, False
    tiers, tier_issue = source_tiers if source_tiers is not None else _context_tiers(cost)
    if tier_issue:
        return {}, {"chat": tier_issue}, False
    extra = {key for row in [cost, *(tier["prices"] for tier in tiers)] for key in INDEPENDENT_COST_FIELDS
             if row.get(key) is not None}
    issues = dict.fromkeys(sorted(extra), "unsupported_cost_dimension")
    if rate is None:
        return {}, {**issues, "reference": "reference_unavailable"}, False
    prices = {}
    for source_field, field in PRICE_FIELDS.items():
        has_tier = any(source_field in tier["prices"] for tier in tiers)
        if source_field in ("cache_read", "cache_write") and cost.get(source_field) is None:
            if has_tier:
                return {}, {**issues, field: "missing_cost"}, False
            continue
        raw, reason = _cost(cost.get(source_field))
        if reason == "tiered_cost":
            # 缓存价分层时也不能用普通输入继承来冒充已换算的缓存价。
            return {}, {**issues, field: reason}, False
        if reason:
            if has_tier:
                return {}, {**issues, field: reason}, False
            issues[field] = reason
            continue
        unit_size, credits = _credits(raw, rate)
        if unit_size is None:
            if has_tier:
                return {}, {**issues, field: "precision_overflow"}, False
            issues[field] = "precision_overflow"
            continue
        key = f"llm_{field}"
        prices[key] = {"capability": key, "unit": "tokens", "unit_size": unit_size,
                       "credits_per_unit": credits, "enabled": True}
        if has_tier:
            converted_tiers = []
            for tier in tiers:
                if source_field not in tier["prices"]:
                    continue
                usd, _ = _cost(tier["prices"][source_field])
                _, amount = _credits(usd, rate)
                if amount is None:
                    return {}, {**issues, field: "precision_overflow"}, False
                converted_tiers.append({"above_tokens": tier["above_tokens"], "credits_per_unit": amount})
            prices[key]["context_tiers"] = converted_tiers
    return prices, issues, all(key in prices for key in ("llm_input_tokens", "llm_output_tokens"))


def _manual_fields(current, proposed, baseline):
    # 字段存在且已偏离上次真正写入的公开值，才视为人工保护项；显式 null 也保留。
    return {key for key, value in proposed.items() if (key in current or key in baseline)
            and value != current.get(key) and (key not in baseline or current.get(key) != baseline[key])}


def _merge(current, proposed, manual, allow_manual):
    accepted = {key: value for key, value in proposed.items() if allow_manual or key not in manual}
    return {**current, **accepted}, accepted


def _valid(parameters):
    from app.model_catalog.parameters import CatalogParameters
    try:
        CatalogParameters.model_validate(parameters)
    except ValidationError:
        return False
    return True


def _proposal(db, entry, source, selected_id, requested_key, trusted_keys):
    status, row, alias, candidates = _resolve_identity(db, entry, selected_id, requested_key, trusted_keys)
    parameters = (row.technical_parameters or {}) if row else {}
    prices = (row.prices or {}) if row else {}
    current_chat = _chat_policy(prices)
    parameter_patch = entry["technical_parameters"]
    parameter_manual = _manual_fields(parameters, parameter_patch, alias.parameter_baseline if alias else {})
    safe_parameters, _ = _merge(parameters, parameter_patch, parameter_manual, False)
    parameter_issues = {} if _valid(safe_parameters) else {"technical_parameters": "inconsistent_token_limits"}
    rate = reference = None
    try:
        _, rate, package_info, fingerprint = _reference(db)
        reference = _reference_read(rate, package_info, fingerprint)
    except HTTPException:
        pass
    source_tiers = _context_tiers(_dict(entry["prices"]))
    price_patch, issues, available = _candidate_prices(entry, rate, source_tiers=source_tiers)
    price_manual = _manual_fields(current_chat, price_patch, _chat_policy(alias.price_baseline) if alias else {})
    if row is not None and any(_chat_policy(legacy) for legacy in db.scalars(select(SiteModelProvider.legacy_prices)
            .where(SiteModelProvider.model_id == row.id, SiteModelProvider.deleted_at.is_(None)))):
        issues["chat"] = "legacy_price_conflict"
        available = False
    base_token = _digest({"entry": entry, "source_version": source["version"], "selected_id": selected_id,
                          "requested_key": requested_key, "resolution": status, "candidates": candidates,
                          "model_id": row.id if row else None, "version": row.version if row else None,
                          "alias_id": alias.id if alias else None, "current_parameters": parameters,
                          "parameter_manual": sorted(parameter_manual)})
    price_token = _digest([base_token, reference, issues, price_patch, current_chat, sorted(price_manual)])
    result = {"source": source, "item": {**entry, "catalog_model_id": str(alias.model_id) if alias else None},
              "resolution": status, "candidates": candidates,
              "model": read_model(row, sources=active_sources(db, row.id)) if row else None,
              "reference": reference, "preview_token": f"{base_token}.{price_token}",
              "parameters": {"before": parameters, "after": {**parameters, **parameter_patch},
                             "manual_fields": sorted(parameter_manual), "issues": parameter_issues,
                             "available": _valid({**parameters, **parameter_patch}) or not parameter_issues},
              "pricing": {"before": wire_prices(prices), "after": wire_prices(_replace_chat(prices, {**current_chat, **price_patch})),
                          "manual_fields": sorted(CHAT_FIELDS[key] for key in price_manual),
                          "issues": issues, "available": available, "source_context_tiers": source_tiers[0]}}
    return result, row, alias, parameter_manual, price_patch, price_manual


@router.post("/preview")
def preview(payload: PreviewInput, db=Depends(get_db), actor=Depends(site_admin)):
    source_key = payload.source_key
    if source_key is None and payload.catalog_model_id is not None:
        for row in active_sources(db, payload.catalog_model_id):
            if row.source == SOURCE_NAME:
                source_key = row.source_key
                break
    if source_key is None:
        raise _error(422, "source_required", "请选择需要检查的公开目录条目")
    body, source = _fetch(refresh=payload.refresh)
    entry = _find_entry(body, source_key)
    result, *_ = _proposal(db, entry, source, payload.catalog_model_id, payload.model_key,
                           _trusted_source_keys(body, entry["canonical_model_id"]))
    return result


@router.post("/apply")
def apply(payload: ApplyInput, db=Depends(get_db), actor=Depends(site_admin)):
    body, source = _fetch()
    if source["stale"]:
        raise _error(503, "source_unavailable", "公开目录不可用，无法应用过期预览")
    entry = _find_entry(body, payload.source_key)
    trusted_keys = _trusted_source_keys(body, entry["canonical_model_id"])
    # 与手工模型、供应商写入及维护重置共用同一锁；唯一索引保护最终写入。
    try:
        settings_locked(db)
    except IntegrityError as exc:
        db.rollback()
        raise _error(409, "stale_preview", "模型配置已由其他操作初始化，请重新预览") from exc
    result, row, alias, parameter_manual, price_patch, price_manual = _proposal(
        db, entry, source, payload.catalog_model_id, payload.model_key, trusted_keys)
    token = result["preview_token"]
    if (token.split(".")[0] != payload.preview_token.split(".")[0]
            or payload.apply_prices and token != payload.preview_token):
        raise _error(409, "stale_preview", "目录、标准模型或参考价格已变化，请重新预览")
    if result["resolution"] == "ambiguous":
        raise _error(409, "identity_conflict", "可能已有同一模型，请确认关联对象或为独立模型提供新标识")
    if payload.apply_prices and not result["pricing"]["available"]:
        if result["pricing"]["issues"].get("reference") == "reference_unavailable":
            raise _error(409, "reference_unavailable", "请先配置可用的充值参考套餐，再检查并换算公开价格")
        raise _error(409, "price_unavailable", "此来源价格不可用，可单独保存模型或技术参数")
    if row is None:
        row = CatalogModel(name=entry["name"], model_key=payload.model_key or entry["model_key"],
                           canonical_model_id=entry["canonical_model_id"], capabilities=[],
                           technical_parameters={}, prices={}, cost_prices={})
        db.add(row)
        action = "new"
    else:
        action = "linked" if alias is None else "unchanged"
    try:
        db.flush()
        if alias is None:
            alias = CatalogModelSource(model_id=row.id, source=SOURCE_NAME, source_key=entry["source_key"],
                                       source_metadata={}, parameter_baseline={}, price_baseline={})
            db.add(alias)
        fields = []
        if row.canonical_model_id is None and entry["canonical_model_id"] is not None:
            # 存量升级不猜测身份；首次显式检查关联规范 ID，确保后续跨供应商去重。
            row.canonical_model_id = entry["canonical_model_id"]
            fields.append("canonical_model_id")
        if payload.apply_parameters:
            parameters, accepted = _merge(row.technical_parameters, entry["technical_parameters"], parameter_manual,
                                          payload.allow_manual_parameters)
            if not _valid(parameters):
                raise _error(409, "parameter_conflict", "公开参数与保留的输入/输出或上下文上限冲突")
            if parameters != row.technical_parameters:
                fields.append("technical_parameters")
                row.technical_parameters = parameters
            alias.parameter_baseline = {**alias.parameter_baseline, **accepted}
            if action == "new" and entry["capabilities"]:
                row.capabilities = entry["capabilities"]
                fields.append("capabilities")
        if payload.apply_prices:
            chat = _chat_policy(row.prices)
            proposed, accepted = _merge(chat, price_patch, price_manual, payload.allow_manual_prices)
            if proposed != chat:
                fields.append("prices")
                row.prices = _replace_chat(row.prices, proposed)
            alias.price_baseline = {**alias.price_baseline, **accepted}
        metadata = {"source": SOURCE_NAME, "source_url": SOURCE_URL,
                    **{key: entry[key] for key in ("source_key", "source_model_id", "provider_id", "provider_name", "name",
                        "canonical_model_id", "technical_parameters", "capabilities", "last_updated", "release_date")},
                    "cost_usd_per_1m": entry["prices"]}
        previous_meta = alias.source_metadata or {}
        if metadata != {key: previous_meta.get(key) for key in metadata}:
            alias.source_metadata = {**metadata, "fetched_at": source["fetched_at"], "source_version": source["version"]}
            fields.append("source")
        if row.source_key in (None, alias.source_key):
            row.source_key = alias.source_key
            row.source_metadata = alias.source_metadata
        if action == "unchanged" and fields:
            action = "updated"
        if action != "unchanged":
            if action != "new":
                row.version += 1
            record(db, actor, "models.catalog_entry_applied", "catalog_model", row.id,
                   details={"source": SOURCE_NAME, "fields": fields, "version": row.version})
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise _error(409, "identity_conflict", "模型或来源已由其他操作保存；请重新预览") from exc
    return {"action": action, "model": read_model(row, sources=active_sources(db, row.id))}
