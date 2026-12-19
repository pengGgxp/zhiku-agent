"""维护共享模型基准价、供应商倍率及其生效价。"""
from decimal import Decimal
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field
from sqlalchemy import select

from app.billing.amounts import decimal_string, effective_multiplier, effective_rate, parse_decimal
from app.billing.catalog_prices import CHAT, price_for
from app.billing.pricing import ModelPrice, complete, preserve_context_tiers, settings_locked
from app.identity.site_auth import site_admin
from app.infra.db import get_db
from app.models import CatalogModel, ModelConnection, SiteModelProvider
from app.operations.site_audit import record

router = APIRouter(prefix="/site/admin/model-pricing", tags=["site-admin"])
ModelMultiplier = Annotated[Decimal, BeforeValidator(parse_decimal),
                           Field(ge=0, le=1000, decimal_places=4, allow_inf_nan=False)]


def quote(prices: dict, default: Decimal, override: Decimal | None):
    multiplier = effective_multiplier(default, override)
    def effective(price):
        result = {**price, "credits_per_unit": decimal_string(effective_rate(price["credits_per_unit"], multiplier))
                  if price.get("credits_per_unit") is not None else None}
        if tiers := price.get("context_tiers"):
            result["context_tiers"] = [{**tier, "credits_per_unit": decimal_string(
                effective_rate(tier["credits_per_unit"], multiplier))} for tier in tiers]
        return result

    return {"effective_multiplier": decimal_string(multiplier), "effective_prices": [
        effective({**price, "capability": key}) for key in CHAT if (price := price_for(prices, key))
    ]}


def complete_prices(policies: list[ModelPrice], previous=None):
    prices = {p.capability: preserve_context_tiers(price_for(previous, p.capability), p.model_dump(
        mode="json", exclude={"context_tiers"} if "context_tiers" not in p.model_fields_set else None))
        for p in policies}
    if len(prices) != len(policies) or not complete(prices):
        raise HTTPException(422, "请完整填写三项模型价格，免费请明确填写 0")
    return prices


class VersionedInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=1, strict=True)


class BasePriceInput(VersionedInput):
    policies: list[ModelPrice] = Field(max_length=3)


class DefaultMultiplierInput(VersionedInput):
    default_multiplier: ModelMultiplier


class OverrideInput(VersionedInput):
    multiplier_override: ModelMultiplier | None


class PreviewInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model_id: UUID
    connection_id: UUID
    mapping_id: UUID | None = None
    policies: list[ModelPrice] | None = Field(default=None, max_length=3)
    default_multiplier: ModelMultiplier | None = None
    multiplier_override: ModelMultiplier | None = None


def read_model(row):
    return {"id": str(row.id), "name": row.name, "version": row.version,
             "configured": complete(row.prices), "prices": [{**price, "capability": key}
                 for key in CHAT if (price := price_for(row.prices, key))]}


def read_connection(row):
    return {"id": str(row.id), "name": row.name, "version": row.version,
            "default_multiplier": decimal_string(row.default_multiplier)}


def read_mapping(row, model, connection):
    return {"id": str(row.id), "name": row.name, "model": row.model, "model_id": str(model.id),
            "connection_id": str(connection.id), "version": row.version,
            "multiplier_override": None if row.multiplier_override is None else decimal_string(row.multiplier_override),
            **quote(model.prices, connection.default_multiplier, row.multiplier_override)}


def get_model(db, identifier, *, version=None):
    row = db.get(CatalogModel, identifier, with_for_update=version is not None, populate_existing=True)
    if row is None or row.retired_at is not None:
        raise HTTPException(404, "共享模型不存在")
    if version is not None and row.version != version:
        raise HTTPException(409, "模型定价已更新，请重新加载后保存")
    return row


@router.get("")
def list_prices(db=Depends(get_db), actor=Depends(site_admin)):
    models = db.scalars(select(CatalogModel).where(CatalogModel.retired_at.is_(None))
                        .order_by(CatalogModel.name, CatalogModel.id)).all()
    connections = db.scalars(select(ModelConnection).where(ModelConnection.deleted_at.is_(None))
                             .order_by(ModelConnection.name, ModelConnection.id)).all()
    mappings = db.execute(select(SiteModelProvider, CatalogModel, ModelConnection)
        .join(CatalogModel).join(ModelConnection).where(CatalogModel.retired_at.is_(None),
            SiteModelProvider.deleted_at.is_(None), ModelConnection.deleted_at.is_(None))
        .order_by(SiteModelProvider.created_at, SiteModelProvider.id))
    return {"models": [read_model(row) for row in models],
            "connections": [read_connection(row) for row in connections],
            "mappings": [read_mapping(*rows) for rows in mappings]}


@router.put("/models/{identifier}")
def update_base(identifier: UUID, payload: BasePriceInput, db=Depends(get_db), actor=Depends(site_admin)):
    settings_locked(db)
    row = get_model(db, identifier, version=payload.version)
    if "chat" not in (row.capabilities or []) and row.capabilities:
        raise HTTPException(422, "此标准模型不支持 Chat")
    if any(price_for(mapping.legacy_prices, key) for mapping in db.scalars(select(SiteModelProvider).where(
            SiteModelProvider.model_id == row.id)) for key in CHAT):
        raise HTTPException(409, "存在旧售价，请在统一模型中预览并确认")
    previous = row.prices or {}
    # 旧三项售价编辑器不会清掉独立配置的缓存创建价或上下文档位。
    nested = {key: value for key, value in (previous.get("chat") or {}).items()
              if key not in {"input_tokens", "cached_input_tokens", "output_tokens"}}
    replacement = {key: value for key, value in previous.items() if key != "chat"}
    row.prices = {**replacement, **({"chat": nested} if nested else {}), **complete_prices(payload.policies, previous)}
    row.capabilities = row.capabilities or ["chat"]
    row.version += 1
    record(db, actor, "models.base_prices_updated", "catalog_model", row.id, details={"fields": list(row.prices)})
    db.commit()
    return read_model(row)


@router.put("/connections/{identifier}")
def update_default(identifier: UUID, payload: DefaultMultiplierInput, db=Depends(get_db), actor=Depends(site_admin)):
    from app.model_catalog.connections import lock_connection

    settings_locked(db)
    row = lock_connection(db, identifier, payload.version)
    previous = decimal_string(row.default_multiplier)
    row.default_multiplier, row.version = payload.default_multiplier, row.version + 1
    record(db, actor, "models.default_multiplier_updated", "model_connection", row.id,
           details={"previous_model_multiplier": previous, "model_multiplier": decimal_string(row.default_multiplier)})
    db.commit()
    return read_connection(row)


@router.put("/mappings/{identifier}")
def update_override(identifier: UUID, payload: OverrideInput, db=Depends(get_db), actor=Depends(site_admin)):
    from app.model_catalog.shared_providers import lock_provider

    settings_locked(db)
    row = lock_provider(db, identifier, payload.version)
    previous = row.multiplier_override
    row.multiplier_override, row.version = payload.multiplier_override, row.version + 1
    record(db, actor, "models.multiplier_override_updated", "model_provider", row.id,
           details={"previous_model_multiplier": None if previous is None else decimal_string(previous),
                    "model_multiplier": None if row.multiplier_override is None else decimal_string(row.multiplier_override)})
    db.commit()
    return read_mapping(row, row.catalog_model, db.get(ModelConnection, row.connection_id))


@router.post("/preview")
def preview(payload: PreviewInput, db=Depends(get_db), actor=Depends(site_admin)):
    model = get_model(db, payload.model_id)
    connection = db.get(ModelConnection, payload.connection_id)
    if connection is None or connection.deleted_at is not None:
        raise HTTPException(404, "供应商连接不存在")
    mapping = db.get(SiteModelProvider, payload.mapping_id) if payload.mapping_id is not None else None
    if payload.mapping_id is not None and (mapping is None or mapping.deleted_at is not None):
        raise HTTPException(404, "模型映射不存在")
    override = payload.multiplier_override if "multiplier_override" in payload.model_fields_set else (
        mapping.multiplier_override if mapping is not None else None)
    return quote(complete_prices(payload.policies, model.prices) if payload.policies is not None else model.prices,
                 payload.default_multiplier if payload.default_multiplier is not None else connection.default_multiplier,
                 override)
