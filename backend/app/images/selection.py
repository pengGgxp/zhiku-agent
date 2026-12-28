"""按标准模型选择符合请求规格的图片线路。"""
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import select

from app.model_catalog.capabilities import ImageConfig
from app.model_catalog.routing import resolve_candidates
from app.models import ImageModelSettings, ModelConnection, SiteModelProvider
from .presets import find


CAPABILITIES = {"generate": "image_generation", "edit": "image_edit"}


def available_models(db, access, *, agent=False):
    """工作台和工具共享可用线路与开放规格，仅按入口选择授权列。"""
    from app.models import CatalogModel, ImageModelOption

    selectable = ImageModelOption.agent_selectable if agent else ImageModelOption.user_selectable
    rows = select(ImageModelOption, CatalogModel).join(CatalogModel).where(
        ImageModelOption.enabled.is_(True), selectable.is_(True),
        CatalogModel.retired_at.is_(None)).order_by(ImageModelOption.sort_order, CatalogModel.name, CatalogModel.id)
    for option, model in db.execute(rows):
        op = option.operation
        try:
            routes = candidates(db, access.user_id, op, model.id)
        except HTTPException as error:
            if error.status_code not in (403, 422, 503):
                raise
            continue
        opened = open_specs(routes, op)
        if not opened:
            continue
        yield option, model, routes, opened


def agent_model_allowed(db, operation, model_id):
    """检查 Agent 显式模型是否仍处于管理员启用并授权的模型池内。"""
    from app.models import ImageModelOption

    return db.scalar(select(ImageModelOption.model_id).where(
        ImageModelOption.operation == operation, ImageModelOption.model_id == model_id,
        ImageModelOption.enabled.is_(True), ImageModelOption.agent_selectable.is_(True))) is not None


def resolve_agent_model(db, operation, value):
    """将 Agent 提供的标准模型 ID 或展示名称解析为 ID。"""
    from app.models import CatalogModel, ImageModelOption
    try:
        from uuid import UUID
        candidate = UUID(str(value))
    except (TypeError, ValueError, AttributeError):
        candidate = None
    query = select(ImageModelOption.model_id).join(CatalogModel, CatalogModel.id == ImageModelOption.model_id).where(
        ImageModelOption.operation == operation, ImageModelOption.enabled.is_(True),
        ImageModelOption.agent_selectable.is_(True))
    if candidate:
        query = query.where(ImageModelOption.model_id == candidate)
    else:
        query = query.where(CatalogModel.name == str(value))
    matches = db.scalars(query).all()
    return matches[0] if len(matches) == 1 else None


def candidates(db, account_id, operation, model_id=None, *, platform=False):
    """未指定模型时沿用站点默认设置；遗留异价映射暂不参与回退。"""
    preferred = None
    if model_id is None:
        settings = db.get(ImageModelSettings, 1)
        model_id = getattr(settings, f"{operation}_model_id", None)
        legacy = getattr(settings, f"{operation}_legacy_mapping_id", None)
        mapping = db.get(SiteModelProvider, legacy) if legacy else None
        if mapping and CAPABILITIES[operation] in (mapping.legacy_prices or {}):
            preferred, model_id = mapping.id, mapping.model_id
        elif mapping and model_id is None:
            model_id = mapping.model_id
    if model_id is None:
        raise HTTPException(503, "图片服务尚未配置，请联系管理员")
    result = []
    for quote in resolve_candidates(db, capability=CAPABILITIES[operation], account_id=account_id,
                                    model_id=model_id, preferred_mapping_id=preferred, platform=platform):
        try:
            config = ImageConfig.model_validate(quote.image_config)
        except ValidationError:
            continue
        if getattr(config, operation):
            result.append((quote, config))
    if not result:
        raise HTTPException(503, "图片服务尚未配置，请联系管理员")
    return result


def configured_specs(config, operation):
    return [(spec.size, spec.quality) for spec in config.specs if spec.operation == operation] or [config.default_for(operation)]


def spec_key(size, quality):
    return f"{size}:{quality}"


def spec_price(quote, size, quality):
    """返回已配置的该组合销售费率，零价同样可用。"""
    sale = quote.sale_quote
    price = sale
    if sale.get("unit") == "spec":
        key = spec_key(size, quality)
        price = next((row for row in sale.get("specs", ()) if row["key"] == key), {})
    if price.get("credits_per_unit") is not None and type(price.get("unit_size")) is int and price["unit_size"] > 0:
        return price
    return None


def priced_spec(quote, size, quality):
    return spec_price(quote, size, quality) is not None


def open_specs(options, operation):
    """枚举当前同一售价组内可执行的组合，保留首个支持它的线路。"""
    result = {}
    for quote, config in options:
        for size, quality in configured_specs(config, operation):
            if (price := spec_price(quote, size, quality)) is not None:
                result.setdefault((size, quality), (quote, config, price))
    return result


def require_user_model(db, payload):
    from app.models import ImageModelOption

    if not db.scalar(select(ImageModelOption.model_id).where(
            ImageModelOption.operation == payload.operation, ImageModelOption.model_id == payload.model_id,
            ImageModelOption.enabled.is_(True), ImageModelOption.user_selectable.is_(True)).with_for_update(read=True)):
        raise HTTPException(403, "该图片模型已不可选，请刷新后重新选择")


def request_candidates(db, account_id, payload, *, agent_only=False):
    """按实际请求确定首选规格及可按同一报价执行的线路。"""
    if agent_only and payload.model_id is not None and not agent_model_allowed(
            db, payload.operation, payload.model_id):
        raise HTTPException(422, "所选图片模型不可用")
    options = candidates(db, account_id, payload.operation, payload.model_id)
    default_size, default_quality = options[0][1].default_for(payload.operation)
    size, quality = payload.size or default_size, payload.quality or default_quality
    options = [(quote, config) for quote, config in options
               if (size, quality) in configured_specs(config, payload.operation)
               and priced_spec(quote, size, quality)
               and payload.count <= config.max_count and len(payload.references) <= config.max_references]
    if not options:
        raise HTTPException(422, "当前图片规格、张数或参考图数量不可用")
    return size, quality, options


def transport_snapshot(quote, config):
    preset = find(config.preset_id)
    return {"model": quote.provider_model, "mapping_id": str(quote.mapping_id), "mapping_version": quote.mapping_version,
            "connection_id": str(quote.connection_id), "connection_version": quote.connection_version,
            "base_url": quote.base_url, "timeout": quote.timeout_seconds, "protocol": config.protocol,
            "image_model": config.image_model, "omit_resolution": bool(preset and preset["omit_resolution"]),
            "preset_id": config.preset_id, "preset_revision": config.preset_revision}


def current_connection(db, transport, mapping_id, *, strict=True, model_id=None):
    """执行前检查线路是否已发布且启用；新版快照额外核对身份和版本。"""
    from uuid import UUID

    mapping = db.get(SiteModelProvider, mapping_id, populate_existing=True)
    connection = db.get(ModelConnection, UUID(transport["connection_id"]), populate_existing=True)
    if (not mapping or not mapping.enabled or not mapping.published
            or not connection or not connection.enabled or not connection.encrypted_api_key):
        return None
    if strict and (str(mapping.model_id) != model_id or mapping.connection_id != connection.id
                   or mapping.version != transport["mapping_version"]
                   or connection.version != transport["connection_version"]):
        return None
    return connection
