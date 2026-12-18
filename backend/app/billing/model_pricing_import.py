"""从 models.dev 预览并选择性导入共享模型价格。"""
import hashlib
import json
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from fractions import Fraction
from typing import Literal
from uuid import UUID

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from app.billing.amounts import SCALE, decimal_string
from app.billing.calculator import package_read, reference_package
from app.billing.catalog_prices import CHAT, price_for
from app.identity.site_auth import site_admin
from app.infra.db import get_db
from app.models import CatalogModel, SiteModelProvider

SOURCE_URL = "https://models.dev/api.json"
SOURCE_NAME = "models.dev"
TOKEN_UNIT_SIZE = 1_000_000
MAX_RATE = 2_147_483_647
_cache = None
CACHE_TTL = timedelta(minutes=10)

router = APIRouter(prefix="/site/admin/model-pricing/import", tags=["site-admin"])


class PreviewInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    source_version: str
    model_ids: list[str] | None = Field(default=None, max_length=5000)
    refresh: bool = False
    reference_fingerprint: str | None = None


class ApplySelection(BaseModel):
    model_id: str
    catalog_model_id: UUID | None = None
    version: int | None = Field(default=None, ge=1)
    action: Literal["new", "update"]
    allow_manual_override: bool = False


class ApplyInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    source_version: str
    reference_fingerprint: str
    selections: list[ApplySelection] = Field(max_length=500)
    batch_id: str | None = Field(default=None, max_length=120)
    batch_index: int | None = Field(default=None, ge=0)
    batch_count: int | None = Field(default=None, ge=1, le=100)


def _source_info(*, fetched_at=None, version=None, cached=False, stale=False, error=None):
    fetched_at = fetched_at or datetime.now(timezone.utc)
    age = max(0, int((datetime.now(timezone.utc) - fetched_at).total_seconds()))
    return {"url": SOURCE_URL, "version": version, "fetched_at": fetched_at.isoformat(),
            "cached": cached, "stale": stale, "age_seconds": age, "error": error}


def _source_decimal(text):
    # 保留常见美元数值的 JSON 数字类型；不能往返的原始小数以字符串保留，避免误报可精确换算。
    number = float(text)
    return number if Decimal(str(number)) == Decimal(text) else text


def _fetch(*, refresh=False):
    global _cache
    if _cache is not None and not refresh and datetime.now(timezone.utc) - _cache["fetched_at"] < CACHE_TTL:
        return _cache["body"], _source_info(fetched_at=_cache["fetched_at"], version=_cache["version"], cached=True)
    try:
        response = httpx.get(SOURCE_URL, timeout=20, follow_redirects=True)
        response.raise_for_status()
        body = response.json(parse_float=_source_decimal)
        if not isinstance(body, dict):
            raise ValueError("models.dev 返回格式不是对象")
        raw = json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
        version = hashlib.sha256(raw).hexdigest()
        _cache = {"body": body, "version": version, "fetched_at": datetime.now(timezone.utc)}
        return body, _source_info(fetched_at=_cache["fetched_at"], version=version)
    except (httpx.HTTPError, ValueError, TypeError) as exc:
        if _cache is not None and not refresh:
            return _cache["body"], _source_info(fetched_at=_cache["fetched_at"], version=_cache["version"], cached=True, stale=True, error=str(exc))
        raise HTTPException(503, "models.dev 暂不可用，且没有可用缓存") from exc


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
    # 参考套餐每元积分可能是循环小数；用精确比值判定，不能先舍入换算率或单价。
    if not cost:
        return TOKEN_UNIT_SIZE, "0"
    # 套餐换算率在 0.0001 到 1 亿之间；排除任何套餐均无法表示的极端指数。
    if cost < Decimal("1e-12") or cost > MAX_RATE * SCALE:
        return None, None
    ticks = Fraction(cost) * Fraction(credits_per_yuan) * SCALE
    if ticks.denominator != 1 or ticks > MAX_RATE * SCALE:
        return None, None
    return TOKEN_UNIT_SIZE, decimal_string(Decimal(ticks.numerator) / SCALE)


def _iter_models(body):
    for provider_id, provider in (body or {}).items():
        if not isinstance(provider_id, str) or len(provider_id) > 120 or not isinstance(provider, dict):
            continue
        models = provider.get("models")
        if not isinstance(models, dict):
            continue
        for model_id, model in models.items():
            if isinstance(model_id, str) and len(model_id) <= 300 and isinstance(model, dict):
                yield provider_id, provider, model_id, model


def _bounded_text(value, fallback, limit):
    if not isinstance(value, str) or not value.strip():
        return fallback
    return value.strip()[:limit]


def _source_key(provider_id, model_id):
    return f"{provider_id}:{model_id}"


def _chat_policy(prices):
    result = {}
    for key in CHAT:
        price = price_for(prices, key)
        if price:
            result[key] = {"capability": key, "unit": price["unit"], "unit_size": price["unit_size"],
                           "credits_per_unit": price.get("credits_per_unit"), "enabled": price.get("enabled", True)}
    return result


def _comparison(prices):
    return {key: {**price, "credits_per_unit": Decimal(str(price["credits_per_unit"]))
                 if price["credits_per_unit"] is not None else None} for key, price in _chat_policy(prices).items()}


def _legacy_conflict(db, existing):
    return bool(existing and any(_chat_policy(prices) for prices in db.scalars(select(SiteModelProvider.legacy_prices)
                                      .where(SiteModelProvider.model_id == existing.id))))


def _model_entry(provider_id, provider, model_id, model, credits_per_yuan, existing):
    source_key = _source_key(provider_id, model_id)
    cost = model.get("cost") or {}
    prices = {}
    reasons = []
    for key, capability in (("input", "llm_input_tokens"), ("cache_read", "llm_cached_input_tokens"), ("output", "llm_output_tokens")):
        if not isinstance(cost, dict):
            reasons.append("tiered_cost" if isinstance(cost, list) else "invalid_price")
            break
        raw, reason = _cost(cost.get(key))
        if reason:
            reasons.append(reason)
            continue
        unit_size, credits = _credits(raw, credits_per_yuan)
        if unit_size is None:
            reasons.append("precision_overflow")
            continue
        prices[capability] = {"capability": capability, "unit": "tokens", "unit_size": unit_size,
                              "credits_per_unit": credits, "enabled": True}
    status = "existing" if existing else "new"
    model_name = _bounded_text(model.get("name"), model_id, 120)
    provider_name = _bounded_text(provider.get("name"), provider_id, 120)
    canonical_model_id = _bounded_text(model.get("canonical_model_id"), "", 300) or None
    metadata = {"source": SOURCE_NAME, "source_key": source_key, "source_url": SOURCE_URL, "source_model_id": model_id,
                "provider_id": provider_id, "provider_name": provider_name,
                "name": model_name, "canonical_model_id": canonical_model_id,
                "modalities": model.get("modalities", {}), "context_limit": (model.get("limit") or {}).get("context"),
                "output_limit": (model.get("limit") or {}).get("output"), "cost_usd_per_1m": cost,
                "last_updated": model.get("last_updated"), "release_date": model.get("release_date")}
    if isinstance(cost, dict) and any(key not in ("input", "output", "cache_read", "cache_write") for key in cost):
        action, reason = "skipped", "tiered_cost"
    elif len(prices) != 3:
        action, reason = "skipped", reasons[0] if reasons else "missing_capability_price"
    elif existing and _comparison(existing.prices) == _comparison(prices) and all(
        existing.source_metadata.get(key, {} if key == "modalities" else None) == metadata[key]
        for key in ("name", "modalities", "context_limit", "output_limit", "cost_usd_per_1m")
    ):
        action, reason = "unchanged", None
    elif existing:
        action, reason = "updated", None
    else:
        action, reason = "new", None
    return {"model_id": source_key, "source_model_id": model_id, "provider_id": provider_id, "provider_name": provider_name,
            "id": source_key, "name": model_name, "canonical_model_id": canonical_model_id,
            "modalities": model.get("modalities", {}), "context_limit": metadata["context_limit"],
            "output_limit": metadata["output_limit"], "prices": cost, "currency": "USD", "unit": "per_1m_tokens",
            "status": status, "action": action, "reason": reason, "metadata": metadata,
            "after": {"policies": list(prices.values())} if action != "skipped" else None,
            "before": {"policies": list(_chat_policy(existing.prices).values())} if existing else None,
            "catalog_model_id": str(existing.id) if existing else None,
            "version": existing.version if existing else None}


def _context(db):
    try:
        package = reference_package(db)
    except HTTPException as exc:
        raise HTTPException(503, exc.detail) from exc
    return package, Fraction(package.credits * 100, package.amount_fen)


def _reference(db):
    package, rate = _context(db)
    payload = package_read(package)
    # 同一个套餐在旧计价规则下产生的预览（包括未建档模型）也不能直接应用。
    raw = json.dumps({"package": payload, "token_unit_size": TOKEN_UNIT_SIZE},
                     sort_keys=True, separators=(",", ":")).encode()
    fingerprint = hashlib.sha256(raw).hexdigest()
    return package, rate, payload, fingerprint


def _catalog_lookup(db):
    rows = db.scalars(select(CatalogModel)).all()
    return {row.source_key: row for row in rows if row.source_key}


def _manual_warning(existing):
    return bool(existing and existing.source_metadata.get("imported_prices") is not None
                and _comparison(existing.prices) != _comparison(existing.source_metadata["imported_prices"]))


def _reference_read(rate, package_info, fingerprint):
    rate = Fraction(rate)
    display = Decimal(rate.numerator) / Decimal(rate.denominator)
    return {"credits_per_cny": decimal_string(display), "unit": "CNY", "usd_cny_rate": "1",
            "package": package_info, "fingerprint": fingerprint}


@router.get("/models.dev")
def directory(refresh: bool = False, db=Depends(get_db), actor=Depends(site_admin)):
    body, source = _fetch(refresh=refresh)
    _, rate, package_info, fingerprint = _reference(db)
    lookup = _catalog_lookup(db)
    entries = [_model_entry(pid, p, mid, m, rate, lookup.get(_source_key(pid, mid))) for pid, p, mid, m in _iter_models(body)]
    for entry in entries:
        entry["metadata"]["fetched_at"] = source["fetched_at"]
        entry["metadata"]["source_version"] = source["version"]
        existing = lookup.get(entry["model_id"])
        if _manual_warning(existing):
            entry.setdefault("warnings", []).append("manual_pricing")
        if _legacy_conflict(db, existing):
            entry.setdefault("warnings", []).append("legacy_price_conflict")
    return {"source": source, "reference": _reference_read(rate, package_info, fingerprint), "models": entries}


@router.post("/preview")
def preview(payload: PreviewInput, db=Depends(get_db), actor=Depends(site_admin)):
    body, source = _fetch(refresh=payload.refresh)
    if source["version"] != payload.source_version:
        raise HTTPException(409, "models.dev 数据已变化，请重新预览")
    _, rate, package_info, fingerprint = _reference(db)
    if payload.reference_fingerprint is not None and payload.reference_fingerprint != fingerprint:
        raise HTTPException(409, "参考充值套餐或计价规则已变化，请重新预览")
    wanted = set(payload.model_ids) if payload.model_ids is not None else None
    lookup = _catalog_lookup(db)
    items = [_model_entry(pid, p, mid, m, rate, lookup.get(_source_key(pid, mid))) for pid, p, mid, m in _iter_models(body) if wanted is None or _source_key(pid, mid) in wanted]
    for entry in items:
        entry["metadata"]["fetched_at"] = source["fetched_at"]
        entry["metadata"]["source_version"] = source["version"]
        existing = lookup.get(entry["model_id"])
        if _manual_warning(existing):
            entry.setdefault("warnings", []).append("manual_pricing")
        if _legacy_conflict(db, existing):
            entry.setdefault("warnings", []).append("legacy_price_conflict")
    return {"source": source, "reference": _reference_read(rate, package_info, fingerprint), "items": items}


@router.post("/apply")
def apply(payload: ApplyInput, db=Depends(get_db), actor=Depends(site_admin)):
    if len({item.model_id for item in payload.selections}) != len(payload.selections):
        raise HTTPException(422, "应用选择中包含重复模型")
    body, source = _fetch(refresh=True)
    if source["stale"]:
        raise HTTPException(503, "models.dev 刷新失败，不能应用过期缓存")
    if source["version"] != payload.source_version:
        raise HTTPException(409, "models.dev 数据已变化，请重新预览")
    _, rate, _, fingerprint = _reference(db)
    if fingerprint != payload.reference_fingerprint:
        raise HTTPException(409, "参考充值套餐或计价规则已变化，请重新预览")
    source_items = {_source_key(pid, mid): (pid, p, mid, m) for pid, p, mid, m in _iter_models(body)}
    applied, skipped = [], []
    for selection in payload.selections:
        item = source_items.get(selection.model_id)
        if item is None:
            skipped.append({"model_id": selection.model_id, "reason": "source_unavailable"}); continue
        pid, provider, source_model_id, model = item
        existing = db.scalar(select(CatalogModel).where(CatalogModel.source_key == selection.model_id)
                             .with_for_update().execution_options(populate_existing=True))
        entry = _model_entry(pid, provider, source_model_id, model, rate, existing)
        if selection.action == "update" and (selection.catalog_model_id is None or selection.version is None):
            skipped.append({"model_id": selection.model_id, "reason": "version_conflict"}); continue
        if entry["action"] == "skipped":
            skipped.append({"model_id": selection.model_id, "reason": entry["reason"]}); continue
        if entry["action"] == "unchanged" and selection.action != "update":
            skipped.append({"model_id": selection.model_id, "reason": "unchanged"}); continue
        if _manual_warning(existing) and not selection.allow_manual_override:
            skipped.append({"model_id": selection.model_id, "reason": "manual_pricing"}); continue
        if selection.action == "update":
            if selection.catalog_model_id is None or selection.version is None or existing is None or selection.catalog_model_id != existing.id or selection.version != existing.version:
                skipped.append({"model_id": selection.model_id, "reason": "version_conflict"}); continue
            if _legacy_conflict(db, existing):
                skipped.append({"model_id": selection.model_id, "reason": "legacy_price_conflict"}); continue
            entry["metadata"]["fetched_at"] = source["fetched_at"]
            entry["metadata"]["source_version"] = source["version"]
            imported = {p["capability"]: p for p in entry["after"]["policies"]}
            existing.prices = {**{key: value for key, value in existing.prices.items() if key != "chat"}, **imported}
            existing.capabilities = sorted(set(existing.capabilities or []) | {"chat"})
            existing.version += 1
            entry["metadata"]["imported_prices"] = {p["capability"]: p for p in entry["after"]["policies"]}
            existing.source_metadata = entry["metadata"]
            applied.append({"model_id": selection.model_id, "catalog_model_id": str(existing.id), "version": existing.version, "action": "updated"})
        elif existing is not None:
            skipped.append({"model_id": selection.model_id, "reason": "alias_conflict"}); continue
        else:
            entry["metadata"]["fetched_at"] = source["fetched_at"]
            entry["metadata"]["source_version"] = source["version"]
            policies = {p["capability"]: p for p in entry["after"]["policies"]}
            entry["metadata"]["imported_prices"] = policies
            row = CatalogModel(name=entry["name"], capabilities=["chat"], prices=policies,
                               source_metadata=entry["metadata"], source_key=selection.model_id, version=1)
            db.add(row); db.flush()
            applied.append({"model_id": selection.model_id, "catalog_model_id": str(row.id), "version": 1, "action": "new"})
    db.commit()
    return {"source": source, "applied": applied, "skipped": skipped}
