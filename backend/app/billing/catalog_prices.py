"""标准售价与供应商成本的独立报价。"""
from decimal import Decimal
from fractions import Fraction

from fastapi import HTTPException
from sqlalchemy import select

from app.billing.amounts import amount, decimal_string, effective_multiplier, parse_decimal
from app.models import CatalogModel, ModelConnection, SiteModelProvider
from app.model_catalog.audio import AUDIO

CHAT = {f"llm_{kind}_tokens": f"{kind}_tokens" for kind in (
    "input", "cached_input", "cache_creation_input", "cache_creation_5m_input", "cache_creation_1h_input", "output")}
LEGACY_CHAT = ("llm_input_tokens", "llm_cached_input_tokens", "llm_output_tokens")
CACHE_CREATION = tuple(key for key in CHAT if key not in LEGACY_CHAT)
CHAT_FALLBACK = {
    "llm_cached_input_tokens": "llm_input_tokens",
    CACHE_CREATION[0]: "llm_input_tokens",
    CACHE_CREATION[1]: CACHE_CREATION[0],
    CACHE_CREATION[2]: CACHE_CREATION[0],
}
CAPABILITIES = ("chat", "image_generation", "image_edit", "video_generation", "video_edit", "embedding", "rerank", *AUDIO)


def token_rate(price):
    """返回基础价的精确每 Token 积分。"""
    return Fraction(str(price["credits_per_unit"])) / price["unit_size"]


def token_rates(price):
    """按每 Token 积分精确比较基础价和各个实际变化的阈值。"""
    size = price["unit_size"]
    base = previous = token_rate(price)
    bands = []
    for tier in price.get("context_tiers", ()):
        effective = Fraction(str(tier["credits_per_unit"])) / size
        if effective != previous:
            bands.append((tier["above_tokens"], effective))
            previous = effective
    return base, tuple(bands)


def context_band(tiers, input_tokens):
    """严格超过门槛时，选择最高适用档；同一档用于整次调用。"""
    return next((tier for tier in reversed(tiers) if input_tokens > tier["above_tokens"]), None)


def margin_fields(price, units, revenue):
    if "cost_credits_per_unit" not in price:
        return {}
    cost = price["cost_credits_per_unit"]
    sale_unit, cost_unit = price["unit"], price.get("cost_unit", price["unit"])
    same_measurement = sale_unit == cost_unit or {sale_unit, cost_unit} == {"images", "spec"}
    measured = (amount(Fraction(units, price.get("cost_unit_size") or price["unit_size"]) * Fraction(cost))
                if cost is not None and (same_measurement or cost_unit == "free") else None)
    return {"cost_credits": decimal_string(measured) if measured is not None else None,
            "gross_margin_credits": decimal_string(revenue - measured) if measured is not None else None}


def price_for(prices, capability):
    prices = prices or {}
    if capability in CHAT:
        return (prices.get("chat") or {}).get(CHAT[capability]) or prices.get(capability)
    return prices.get(capability)


def chat_price_chain(capability):
    """先查明确配置，再按期限、默认写入、普通输入的顺序继承。"""
    yield capability
    while capability in CHAT_FALLBACK:
        capability = CHAT_FALLBACK[capability]
        yield capability


def sale_basis(prices, legacy_prices, capability, *, inherit_cache_read=True):
    """返回原始售价格式、是否为旧线路价及实际采用的计价能力。"""
    chain = ((capability,) if capability == "llm_cached_input_tokens" and not inherit_cache_read
             else chat_price_chain(capability))
    for key in chain:
        legacy = price_for(legacy_prices, key)
        if legacy is not None:
            return legacy, True, key
        current = price_for(prices, key)
        if current is not None:
            return current, False, key
    return None, False, capability


def cost_basis(model_prices, cost_prices, legacy_cost_prices, capability):
    """创建成本优先继承独立成本；历史显式读取售价保留原成本规则。"""
    for key in chat_price_chain(capability):
        legacy = price_for(legacy_cost_prices, key)
        if legacy is not None:
            return legacy, "legacy_mapping_cost", key
        independent = price_for(cost_prices, key)
        if independent is not None:
            return independent, "catalog_cost", key
        if capability not in CACHE_CREATION:
            base = price_for(model_prices, key)
            if base is not None:
                return base, "catalog_sale_base", key
    base, _, key = sale_basis(model_prices, None, capability)
    return base, "catalog_sale_base" if base is not None else None, key


def inherited_price(capability, basis):
    return {"inherited_from": CHAT[basis]} if basis != capability else {}


def rate(price, factor=Decimal(1), *, spec_key=None):
    if not price or not price.get("enabled", True):
        return None
    selected = price
    unit = price.get("unit")
    if unit == "spec" and spec_key is not None:
        selected = next((spec for spec in price.get("specs", []) if spec.get("key") == spec_key), None)
        if selected is None:
            return None
    val = selected.get("credits_per_unit")
    if val is None and not (unit == "spec" and spec_key is None):
        return None
    size = selected.get("unit_size", 1)
    if type(size) is not int or size < 1:
        return None
    tiers = price.get("context_tiers") if unit == "tokens" else None
    return {"unit": unit, "unit_size": size, "enabled": True,
             "credits_per_unit": decimal_string(parse_decimal(val) * factor) if val is not None else None,
             **({"context_tiers": [{"above_tokens": tier["above_tokens"],
                                   "credits_per_unit": decimal_string(parse_decimal(tier["credits_per_unit"]) * factor)}
                                  for tier in tiers]} if tiers else {}),
            "specs": [{**spec, "credits_per_unit": decimal_string(parse_decimal(spec["credits_per_unit"]) * factor)}
                      for spec in price.get("specs", []) if spec.get("credits_per_unit") is not None],
            **({"spec_key": spec_key} if unit == "spec" and spec_key is not None else {})}


def public_prices(model, account_multiplier_percent=100, *, mapping=None):
    """仅返回能力与已计算的用户价，不复用内部快照。"""
    prices = {}
    sales = model.sales_multiplier if model.sales_multiplier is not None else Decimal(1)
    account = Decimal(account_multiplier_percent) / 100
    for key in (*CHAT, *CAPABILITIES[1:]):
        base, legacy, basis = sale_basis(model.prices, mapping.legacy_prices if mapping else None, key)
        value = rate(base, account * (1 if legacy else sales))
        if value is not None:
            if key in CHAT:
                prices.setdefault("chat", {})[CHAT[key]] = {**value, **inherited_price(key, basis)}
            else:
                prices[key] = value
    return prices


def resolve_model_quote(db, account_id, model_id, capability, *, context=None, spec_key=None, mapping_id=None):
    from app.billing.workspace import context_for_workspace

    context = context if context is not None else context_for_workspace(db, account_id)
    model = db.get(CatalogModel, model_id, populate_existing=True)
    mapping = db.get(SiteModelProvider, mapping_id, populate_existing=True) if mapping_id is not None else None
    if mapping_id is not None and mapping is None:
        raise HTTPException(503, "模型服务暂不可用")
    return model_sale_quote(model, mapping, capability, context, spec_key=spec_key)


def model_sale_quote(model, mapping, capability, context, *, spec_key=None, inherit_cache_read=True):
    """使用已加载的版本生成不含凭据的标准售价快照。"""
    if not model or model.retired_at is not None or (mapping is not None and (
            mapping.deleted_at is not None or mapping.model_id != model.id)):
        raise HTTPException(503, "模型服务暂不可用")
    base, legacy, basis = sale_basis(model.prices, mapping.legacy_prices if mapping else None, capability,
                                    inherit_cache_read=inherit_cache_read)
    sales = model.sales_multiplier if model.sales_multiplier is not None else Decimal(1)
    value = rate(base, Decimal(1) if legacy else sales, spec_key=spec_key)
    if spec_key is not None and not value and (base or {}).get("unit") == "spec":
        raise HTTPException(422, "此音频计量项没有配置价格" if capability in AUDIO else "此图片规格没有配置价格")
    if not value or (value["credits_per_unit"] is None and not value["specs"]):
        raise HTTPException(503, "模型价格尚未配置")
    return {**value, **inherited_price(capability, basis), "capability": capability, "configured": True, "version": model.version,
            "source": "legacy_mapping_sale" if legacy else "catalog_model",
            "source_id": str(mapping.id if legacy else model.id), "model_id": str(model.id),
            "model_version": model.version, "sales_multiplier": decimal_string(sales),
            "sale_credits_per_unit": value["credits_per_unit"],
            "account_multiplier_percent": context.get("multiplier_percent", 100)}


def mapping_cost_quote(mapping, connection, model, capability, *, spec_key=None):
    """使用已加载的版本生成不含凭据的线路成本快照。"""
    base, source, basis = cost_basis(model.prices, model.cost_prices, mapping.legacy_cost_prices, capability)
    factor = (Decimal(1) if source == "legacy_mapping_cost" else
              effective_multiplier(connection.default_multiplier, mapping.multiplier_override))
    value = rate(base, factor, spec_key=spec_key)
    return {**(value or {}), "cost_credits_per_unit": value["credits_per_unit"] if value else None,
             "cost_unit": value["unit"] if value else None, "cost_unit_size": value["unit_size"] if value else None,
             "cost_multiplier": decimal_string(factor), "mapping_id": str(mapping.id), "mapping_version": mapping.version,
              "connection_id": str(connection.id), "connection_version": connection.version,
              **({"cost_context_tiers": value["context_tiers"]} if value and "context_tiers" in value else {}),
             **({"cost_inherited_from": CHAT[basis]} if basis != capability else {})}


def resolve_mapping_cost(db, mapping_id, capability, *, spec_key=None):
    row = db.execute(select(SiteModelProvider, ModelConnection, CatalogModel)
                     .join(ModelConnection, SiteModelProvider.connection_id == ModelConnection.id)
                     .join(CatalogModel, SiteModelProvider.model_id == CatalogModel.id)
                     .where(SiteModelProvider.id == mapping_id, CatalogModel.retired_at.is_(None))
                     .execution_options(populate_existing=True)).one_or_none()
    if row is None:
        raise HTTPException(503, "模型服务暂不可用")
    return mapping_cost_quote(*row, capability, spec_key=spec_key)
