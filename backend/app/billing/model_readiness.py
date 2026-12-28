"""为管理端批量读取模型就绪状态、线路和同单位的价格试算。"""

from collections import defaultdict
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Literal
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import contains_eager

from app.billing.amounts import amount, decimal_string, effective_multiplier, exact_charge
from app.billing.catalog_prices import CHAT, context_band, cost_basis, inherited_price, margin_fields, price_for, rate, sale_basis
from app.model_catalog.audio import AUDIO, METERS
from app.model_catalog.capabilities import ImageConfig
from app.model_catalog.providers import connection_ready
from app.model_catalog.shared_providers import configured_capabilities
from app.model_catalog.thinking import resolve_thinking
from app.model_runtime.responses import validate_thinking
from app.models import ModelConnection, SiteModelProvider

ReadinessFilter = Literal["ready", "partial", "blocked", "attention"]
IMAGE_OPERATIONS = {"image_generation": "generate", "image_edit": "edit"}
REASON_ORDER = ("not_published", "pricing_unconfigured", "service_not_ready", "connection_disabled",
                "line_disabled", "capability_unconfigured")
RATE_ERRORS = (InvalidOperation, TypeError, ValueError, KeyError)


@dataclass(frozen=True)
class Line:
    mapping: SiteModelProvider
    connection: ModelConnection
    reasons: dict[str, str | None]
    image_specs: dict[str, set[str]]

    def identity(self):
        return {"mapping_id": str(self.mapping.id), "connection_id": str(self.connection.id),
                "connection_name": self.connection.name, "name": self.mapping.name}

    def read(self):
        return {**self.identity(), "upstream_model": self.mapping.model, "priority": self.mapping.priority,
                "enabled": self.mapping.enabled, "published": self.mapping.published,
                "connection_enabled": self.connection.enabled,
                "capabilities": [{"capability": cap, **_state(reason)} for cap, reason in self.reasons.items()]}


def _state(reason):
    return {"status": "ready" if reason is None else "blocked", "reason": reason}


def _quote(price, factor=Decimal(1), *, spec_key=None, inheritance=None):
    try:
        value = rate(price, factor, spec_key=spec_key)
    except RATE_ERRORS:
        return None
    if value is not None and spec_key in METERS:
        value["unit"] = "tokens" if spec_key == "input:audio_tokens" else spec_key.split(":")[1]
    if value is None or value["credits_per_unit"] is None:
        return None
    return {**{key: value[key] for key in ("unit", "unit_size", "credits_per_unit", "context_tiers") if key in value},
            **(inheritance or {})}


def _sale(model, mapping, key, spec_key=None):
    current, legacy, basis = sale_basis(model.prices, mapping.legacy_prices, key)
    return (_quote(current, Decimal(1) if legacy else model.sales_multiplier, spec_key=spec_key,
                   inheritance=inherited_price(key, basis)),
             "legacy_mapping_sale" if legacy else "catalog_model" if current else None)


def _connected(connection, credentials):
    # 只保留可用性布尔值。同一个供应商在同一批读取中仅尝试解密一次。
    if connection.id not in credentials:
        credentials[connection.id] = connection_ready(connection)
    return credentials[connection.id]


def describe_lines(model, pairs, *, credentials=None):
    """计算现役线路对各个声明能力的配置就绪状态，不发起上游请求。"""
    credentials = {} if credentials is None else credentials
    result = []
    for mapping, connection in sorted(pairs, key=lambda pair: (-pair[0].priority, str(pair[0].id))):
        if connection is None:
            continue
        supported = set(mapping.capabilities or model.capabilities)
        caps = [cap for cap in model.capabilities if cap in supported]
        configured = configured_capabilities(mapping, connection)
        if "chat" in configured:
            try:
                validate_thinking(mapping.chat_protocol, resolve_thinking(mapping).select())
            except (HTTPException, ValueError, TypeError):
                configured.discard("chat")

        image_defaults, image_specs = {}, {}
        if configured.intersection(IMAGE_OPERATIONS):
            try:
                from app.model_catalog.capabilities import effective_image_config
                image = ImageConfig.model_validate(effective_image_config(mapping))
            except ValueError:
                configured.difference_update(IMAGE_OPERATIONS)
            else:
                for cap, op in IMAGE_OPERATIONS.items():
                    if cap in configured:
                        default = ":".join(image.default_for(op))
                        image_defaults[cap] = default
                        image_specs[cap] = {f"{spec.size}:{spec.quality}" for spec in image.specs
                                            if spec.operation == op} or {default}

        reasons = {}
        for cap in caps:
            if cap not in configured:
                reason = "capability_unconfigured"
            elif not mapping.enabled:
                reason = "line_disabled"
            elif not connection.enabled:
                reason = "connection_disabled"
            elif not mapping.model.strip() or not _connected(connection, credentials):
                reason = "service_not_ready"
            elif cap in AUDIO and not (rate(sale_basis(model.prices, mapping.legacy_prices, cap)[0]) or {}).get("specs"):
                reason = "pricing_unconfigured"
            elif cap not in AUDIO and not all(_sale(model, mapping, key, image_defaults.get(cap))[0]
                         for key in (CHAT if cap == "chat" else (cap,))):
                reason = "pricing_unconfigured"
            # 知识库按平台身份调用检索能力，不要求向用户发布线路。
            elif not mapping.published and cap not in {"embedding", "rerank"}:
                reason = "not_published"
            else:
                reason = None
            reasons[cap] = reason
        result.append(Line(mapping, connection, reasons, image_specs))
    return result


def _summarize(model, lines):
    capabilities = []
    for cap in model.capabilities:
        current = [line.reasons.get(cap, "capability_unconfigured") for line in lines]
        ready = current.count(None)
        reason = None if ready else next((key for key in REASON_ORDER if key in current), "no_line")
        capabilities.append({"capability": cap, **_state(reason), "ready_line_count": ready})
    ready_caps = sum(cap["status"] == "ready" for cap in capabilities)
    return {"status": ("ready" if ready_caps == len(capabilities) else "partial") if ready_caps else "blocked",
            "line_count": len(lines), "ready_line_count": sum(None in line.reasons.values() for line in lines),
            "capabilities": capabilities}


def load_readiness_lines(db, models):
    """从当前工作会话按批读取现役映射、标准模型关系及供应商。"""
    models = list(models)
    grouped = defaultdict(list)
    for start in range(0, len(models), 500):
        ids = [model.id for model in models[start:start + 500]]
        stmt = (select(SiteModelProvider, ModelConnection).join(ModelConnection).join(SiteModelProvider.catalog_model)
                .options(contains_eager(SiteModelProvider.catalog_model))
                .where(SiteModelProvider.model_id.in_(ids), SiteModelProvider.deleted_at.is_(None),
                       ModelConnection.deleted_at.is_(None)))
        for mapping, connection in db.execute(stmt):
            grouped[mapping.model_id].append((mapping, connection))
    credentials = {}
    return {model.id: describe_lines(model, grouped[model.id], credentials=credentials) for model in models}


def load_model_readiness(db, models) -> dict[UUID, dict]:
    """返回标准模型就绪摘要，供列表及跨域只读概览复用。"""
    models = list(models)
    lines = load_readiness_lines(db, models)
    return {model.id: _summarize(model, lines[model.id]) for model in models}


def read_readiness_detail(db, model):
    lines = load_readiness_lines(db, [model])[model.id]
    return {"readiness": _summarize(model, lines), "lines": [line.read() for line in lines],
            "pricing_comparison": pricing_comparison(model, lines)}


def _cost_basis(model, line, key, *, prices=None, cost_prices=None):
    base, source, basis = cost_basis(model.prices if prices is None else prices,
                                     model.cost_prices if cost_prices is None else cost_prices,
                                     line.mapping.legacy_cost_prices, key)
    factor = effective_multiplier(line.connection.default_multiplier, line.mapping.multiplier_override)
    factor_source = "connection_default" if line.mapping.multiplier_override is None else "mapping_override"
    if source == "legacy_mapping_cost":
        factor, factor_source = Decimal(1), source
    return base, source, factor, factor_source, inherited_price(key, basis)


def _margin(sale, cost, *, unsupported=False):
    if unsupported:
        return "spec_unsupported", None, None
    if sale is None:
        return "sale_missing", None, None
    if cost is None:
        return "cost_missing", None, None
    units = sale["unit_size"]
    comparable = margin_fields({**sale, "cost_unit": cost["unit"], "cost_unit_size": cost["unit_size"],
                                "cost_credits_per_unit": cost["credits_per_unit"]},
                               units, amount(exact_charge(units, sale)))
    if comparable["cost_credits"] is None:
        return "unit_mismatch", None, None
    return "comparable", comparable["cost_credits"], comparable["gross_margin_credits"]


def _specs(*prices):
    return {spec["key"]: spec.get("label") or None for price in prices if price and price.get("unit") == "spec"
            for spec in price.get("specs", [])}


def _band_quote(quote, minimum):
    if quote is None:
        return None
    effective = dict(quote)
    band = context_band(effective.pop("context_tiers", ()), minimum)
    if band:
        effective["credits_per_unit"] = band["credits_per_unit"]
    return effective


def _context_comparisons(sale, current_sale, cost, after, *, unsupported, cost_changes):
    thresholds = {tier["above_tokens"] for quote in (sale, current_sale, cost, after) if quote
                  for tier in quote.get("context_tiers", ())}
    result = []
    for threshold in sorted(thresholds):
        draft_band, current_band, cost_band, after_band = (
            _band_quote(quote, threshold + 1) for quote in (sale, current_sale, cost, after))
        status, normalized_cost, margin = _margin(draft_band, cost_band, unsupported=unsupported)
        result.append({"above_tokens": threshold, "sale": draft_band, "current_sale": current_band, "cost": cost_band,
                       "comparison_status": status, "cost_for_sale_unit": normalized_cost, "gross_margin_credits": margin,
                       "after_cost": after_band if cost_changes else None,
                       "after_gross_margin_credits": _margin(draft_band, after_band, unsupported=unsupported)[2]
                       if cost_changes else None})
    return result


def pricing_comparison(model, lines, *, proposed_prices=None, proposed_multiplier=None, proposed_cost_prices=None):
    """把拟售与每条线路的当前成本对齐；绝不据此冻结或扣费。"""
    proposed = model.prices if proposed_prices is None else proposed_prices
    factor = model.sales_multiplier if proposed_multiplier is None else proposed_multiplier
    items = []
    for cap in model.capabilities:
        relevant = [line for line in lines if cap in line.reasons]
        for key in CHAT if cap == "chat" else (cap,):
            draft, _, basis = sale_basis(proposed, None, key)
            costs = [_cost_basis(model, line, key) for line in relevant]
            specs = _specs(*(price_for(line.mapping.legacy_prices, key) for line in relevant),
                           *(price for price, *_ in costs), price_for(model.prices, key), draft)
            # 若任一来源按规格计价，也列出线路支持但没有配置相应价格的规格。
            if specs:
                for line in relevant:
                    for spec in sorted(line.image_specs.get(cap, ())):
                        specs.setdefault(spec, None)
            rows = specs.items() if specs else [(None, None)]
            for spec_key, label in rows:
                sale = _quote(draft, factor, spec_key=spec_key, inheritance=inherited_price(key, basis))
                comparisons = []
                for line, (current_base, source, cost_factor, factor_source, cost_inheritance) in zip(relevant, costs):
                    unsupported = cap in IMAGE_OPERATIONS and spec_key is not None and spec_key not in line.image_specs.get(cap, ())
                    current_sale, sale_source = _sale(model, line.mapping, key, spec_key)
                    cost = _quote(current_base, cost_factor, spec_key=spec_key, inheritance=cost_inheritance)
                    comparison, normalized_cost, margin = _margin(sale, cost, unsupported=unsupported)
                    after_base, _, after_factor, _, after_inheritance = _cost_basis(
                        model, line, key, prices=proposed_prices, cost_prices=proposed_cost_prices)
                    after = _quote(after_base, after_factor, spec_key=spec_key, inheritance=after_inheritance)
                    cost_changes = after != cost
                    tiers = _context_comparisons(sale, current_sale, cost, after, unsupported=unsupported,
                                                 cost_changes=cost_changes)
                    comparisons.append({**line.identity(), **_state(line.reasons[cap]),
                        "current_sale": current_sale, "current_sale_source": sale_source,
                        "cost": cost, "cost_source": source,
                        "cost_multiplier": decimal_string(cost_factor) if source else None,
                        "cost_multiplier_source": factor_source if source else None,
                        "comparison_status": comparison, "cost_for_sale_unit": normalized_cost,
                        "gross_margin_credits": margin, "cost_changes_on_apply": cost_changes,
                        "after_cost": after if cost_changes else None,
                        "after_gross_margin_credits": _margin(sale, after, unsupported=unsupported)[2]
                         if cost_changes else None, **({"context_tiers": tiers} if tiers else {})})
                items.append({"capability": cap, "dimension": CHAT.get(key), "spec_key": spec_key,
                              "spec_label": label, "sale": sale, "lines": comparisons})
    return items
