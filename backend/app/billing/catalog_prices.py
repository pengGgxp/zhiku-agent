"""标准售价与供应商成本的独立报价。"""
from decimal import Decimal
from fractions import Fraction

from fastapi import HTTPException
from sqlalchemy import select

from app.billing.amounts import amount, decimal_string, effective_multiplier, parse_decimal
from app.models import CatalogModel, ModelConnection, SiteModelProvider

CHAT = {f"llm_{kind}_tokens": f"{kind}_tokens" for kind in ("input", "cached_input", "output")}
CAPABILITIES = ("chat", "image_generation", "image_edit", "embedding", "rerank")


def token_rate(price):
    """返回精确的每 Token 积分，供不同计量单位的报价做等价比较。"""
    return Fraction(str(price["credits_per_unit"])) / price["unit_size"]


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
    return {"unit": unit, "unit_size": size, "enabled": True,
            "credits_per_unit": decimal_string(parse_decimal(val) * factor) if val is not None else None,
            "specs": [{**spec, "credits_per_unit": decimal_string(parse_decimal(spec["credits_per_unit"]) * factor)}
                      for spec in price.get("specs", []) if spec.get("credits_per_unit") is not None],
            **({"spec_key": spec_key} if unit == "spec" and spec_key is not None else {})}


def public_prices(model, account_multiplier_percent=100, *, mapping=None):
    """仅返回能力与已计算的用户价，不复用内部快照。"""
    prices = {}
    sales = model.sales_multiplier if model.sales_multiplier is not None else Decimal(1)
    account = Decimal(account_multiplier_percent) / 100
    for key in (*CHAT, *CAPABILITIES[1:]):
        legacy = price_for(mapping.legacy_prices, key) if mapping else None
        value = rate(legacy or price_for(model.prices, key), account * (1 if legacy else sales))
        if value is not None:
            if key in CHAT:
                prices.setdefault("chat", {})[CHAT[key]] = value
            else:
                prices[key] = value
    return prices


def resolve_model_quote(db, account_id, model_id, capability, *, context=None, spec_key=None, mapping_id=None):
    from app.billing.workspace import context_for_workspace

    context = context if context is not None else context_for_workspace(db, account_id)
    model = db.get(CatalogModel, model_id, populate_existing=True)
    mapping = db.get(SiteModelProvider, mapping_id, populate_existing=True) if mapping_id is not None else None
    if not model or (mapping_id is not None and (not mapping or mapping.model_id != model.id)):
        raise HTTPException(503, "模型服务暂不可用")
    legacy = price_for(mapping.legacy_prices, capability) if mapping else None
    sales = model.sales_multiplier if model.sales_multiplier is not None else Decimal(1)
    value = rate(legacy or price_for(model.prices, capability), Decimal(1) if legacy else sales, spec_key=spec_key)
    if spec_key is not None and not value and (legacy or price_for(model.prices, capability) or {}).get("unit") == "spec":
        raise HTTPException(422, "此图片规格没有配置价格")
    if not value or (value["credits_per_unit"] is None and not value["specs"]):
        raise HTTPException(503, "模型价格尚未配置")
    return {**value, "capability": capability, "configured": True, "version": model.version,
            "source": "legacy_mapping_sale" if legacy else "catalog_model",
            "source_id": str(mapping.id if legacy else model.id), "model_id": str(model.id),
            "model_version": model.version, "sales_multiplier": decimal_string(sales),
            "sale_credits_per_unit": value["credits_per_unit"],
            "account_multiplier_percent": context.get("multiplier_percent", 100)}


def resolve_mapping_cost(db, mapping_id, capability, *, spec_key=None):
    row = db.execute(select(SiteModelProvider, ModelConnection, CatalogModel)
                     .join(ModelConnection, SiteModelProvider.connection_id == ModelConnection.id)
                     .join(CatalogModel, SiteModelProvider.model_id == CatalogModel.id)
                     .where(SiteModelProvider.id == mapping_id).execution_options(populate_existing=True)).one_or_none()
    if row is None:
        raise HTTPException(503, "模型服务暂不可用")
    mapping, connection, model = row
    legacy = price_for(mapping.legacy_cost_prices, capability)
    base = legacy or price_for(model.cost_prices, capability) or price_for(model.prices, capability)
    factor = Decimal(1) if legacy else effective_multiplier(connection.default_multiplier, mapping.multiplier_override)
    value = rate(base, factor, spec_key=spec_key)
    return {**(value or {}), "cost_credits_per_unit": value["credits_per_unit"] if value else None,
            "cost_unit": value["unit"] if value else None, "cost_unit_size": value["unit_size"] if value else None,
            "cost_multiplier": decimal_string(factor), "mapping_id": str(mapping.id), "mapping_version": mapping.version,
            "connection_id": str(connection.id), "connection_version": connection.version}
