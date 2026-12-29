"""管理标准目录、统一售价确认及计费明细。"""
from decimal import Decimal
from hashlib import sha256
import json
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, ValidationError, field_validator, model_validator
from sqlalchemy import func, or_, select, text
from sqlalchemy.exc import IntegrityError

from app.billing.admin_usage import read_usage_events
from app.billing.amounts import decimal_string, parse_decimal
from app.billing.catalog_prices import CHAT
from app.billing.model_pricing import ModelMultiplier, get_model
from app.billing.model_readiness import (ReadinessFilter, describe_lines, load_model_readiness,
                                        pricing_comparison, read_readiness_detail)
from app.billing.pricing import (ContextPriceTier, MAX_CONTEXT_TIERS, ordered_context_tiers,
                                 preserve_context_tiers, settings_locked)
from app.identity.site_auth import site_admin
from app.infra.db import get_db
from app.model_catalog.parameters import CatalogParameters
from app.models import CatalogModel, CatalogModelSource, ModelConnection, SearchModelSettings, SiteModelProvider
from app.model_catalog.audio import AUDIO, Capability, validate_meters
from app.operations.site_audit import record

router = APIRouter(prefix="/site/admin/unified-models", tags=["site-admin"])
Rate = Annotated[Decimal, BeforeValidator(parse_decimal), Field(ge=0, le=2_147_483_647, decimal_places=4)]
UnitSize = Annotated[int, Field(ge=1, le=2_147_483_647, strict=True)]
TOKEN_UNIT_SIZE = 1_000_000
ModelKey = Annotated[str, Field(min_length=1, max_length=200, pattern=r"^[a-z0-9][a-z0-9._:/-]*$")]
CHAT_FIELDS = {**CHAT, **{f"llm_{name}": name for name in (
    "cache_creation_input_tokens", "cache_creation_5m_input_tokens", "cache_creation_1h_input_tokens")}}


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class SearchDefaults(Input):
    embedding_model_id: UUID | None
    rerank_model_id: UUID | None
    version: int = Field(ge=1, strict=True)


class Spec(Input):
    # 最后一个冒号分隔质量，尺寸本身可能是宽高比，如 9:16:2K。
    key: str = Field(pattern=r"^[^:]+(?::[^:]+)*:[^:]+$", max_length=120)
    label: str = Field(default="", max_length=120)
    unit_size: UnitSize = 1
    credits_per_unit: Rate


class Price(Input):
    unit: Literal["tokens", "requests", "free", "images", "seconds", "spec"]
    unit_size: UnitSize = 1
    credits_per_unit: Rate | None = None
    enabled: bool = True
    specs: list[Spec] = Field(default_factory=list, max_length=100)
    context_tiers: list[ContextPriceTier] = Field(default_factory=list, max_length=MAX_CONTEXT_TIERS)

    _sort_tiers = field_validator("context_tiers")(ordered_context_tiers)

    @model_validator(mode="before")
    @classmethod
    def default_token_size(cls, data):
        if isinstance(data, dict) and data.get("unit") == "tokens" and "unit_size" not in data:
            return {**data, "unit_size": TOKEN_UNIT_SIZE}
        return data

    @model_validator(mode="after")
    def check_shape(self):
        if self.context_tiers and (self.unit != "tokens" or self.credits_per_unit is None):
            raise ValueError("上下文档位需要按 Token 计价的基础费率")
        if self.unit == "spec":
            if self.credits_per_unit is not None or not self.specs or len({s.key for s in self.specs}) != len(self.specs):
                raise ValueError("请填写唯一规格的价格，不要同时填写统一单价")
        elif self.specs:
            raise ValueError("仅按规格定价时可填写规格价格")
        elif self.unit == "free":
            if self.credits_per_unit not in (None, Decimal(0)) or self.unit_size != 1:
                raise ValueError("免费计价的单位量须为 1，售价须为 0")
            self.credits_per_unit = Decimal(0)
        elif self.enabled and self.credits_per_unit is None:
            raise ValueError("请填写单价；免费请明确填写 0")
        return self


class ChatPrices(Input):
    input_tokens: Price | None = None
    cached_input_tokens: Price | None = None
    output_tokens: Price | None = None
    cache_creation_input_tokens: Price | None = None
    cache_creation_5m_input_tokens: Price | None = None
    cache_creation_1h_input_tokens: Price | None = None

    @model_validator(mode="before")
    @classmethod
    def default_chat_unit(cls, data):
        if not isinstance(data, dict):
            return data
        return {key: {"unit": "tokens", **price} if key in CHAT_FIELDS.values() and isinstance(price, dict) else price
                for key, price in data.items()}

    @model_validator(mode="after")
    def check_units(self):
        if any(price is not None and (price.unit != "tokens" or price.credits_per_unit is None)
               for name in CHAT_FIELDS.values() if (price := getattr(self, name, None)) is not None):
            raise ValueError("Chat 的价格必须按 tokens 计价")
        return self


class Prices(Input):
    speech_synthesis: Price | None = None
    speech_recognition: Price | None = None
    voice_cloning: Price | None = None
    voice_design: Price | None = None
    music_generation: Price | None = None
    sound_generation: Price | None = None
    audio_edit: Price | None = None
    audio_separation: Price | None = None
    chat: ChatPrices | None = None
    image_generation: Price | None = None
    image_edit: Price | None = None
    video_generation: Price | None = None
    video_edit: Price | None = None
    embedding: Price | None = None
    rerank: Price | None = None

    @model_validator(mode="before")
    @classmethod
    def default_units(cls, data):
        if not isinstance(data, dict):
            return data
        return {key: ({"unit": unit, "unit_size": size, **price}
                      if unit and isinstance(price, dict) and "unit" not in price else price)
                for key, price in data.items()
                 for unit, size in [({"embedding": ("tokens", TOKEN_UNIT_SIZE), "rerank": ("requests", 1),
                                     "image_generation": ("images", 1), "image_edit": ("images", 1),
                                     "video_generation": ("seconds", 1), "video_edit": ("requests", 1)}.get(key, (None, 1)))]}

    @model_validator(mode="after")
    def check_units(self):
        for key in AUDIO:
            value = getattr(self, key)
            if value:
                if value.unit != "spec":
                    raise ValueError("音频须按计量项填写价格，免费请输入 0")
                validate_meters(key, value.specs)
        for key in ("image_generation", "image_edit", "video_generation", "video_edit", "embedding", "rerank"):
            value = getattr(self, key)
            allowed = {"images", "spec"} if key.startswith("image_") else {"tokens", "requests", "free"}
            if key.startswith("video_"):
                allowed = {"seconds"} if key == "video_generation" else {"requests"}
            if value and value.unit not in allowed:
                raise ValueError(f"{key} 的计价单位不受支持")
            if value and value.context_tiers:
                raise ValueError("仅 Chat 价格支持上下文档位")
        return self

    def stored(self):
        # 统一 API 写入运行时使用的各项低层费率；未配置的缓存项留给运行时继承。
        prices = self.model_dump(mode="json", exclude_none=False, exclude_unset=False)
        chat = prices.pop("chat") or {}
        for key, field in CHAT_FIELDS.items():
            if chat.get(field) is not None:
                item = chat[field].copy()
                item.pop("specs", None)
                if "context_tiers" not in getattr(self.chat, field).model_fields_set:
                    item.pop("context_tiers", None)
                prices[key] = {"capability": key, **item}
        return {key: ({k: v for k, v in value.items() if k != "context_tiers"} if key not in CHAT_FIELDS else value)
                for key, value in prices.items() if value is not None}


class SalesPrices(Prices):
    @model_validator(mode="after")
    def check_chat_base(self):
        if self.chat is not None and (self.chat.input_tokens is None or self.chat.output_tokens is None):
            raise ValueError("请填写 Chat 普通输入和输出售价")
        return self


class ModelChanges(Input):
    prices: SalesPrices | None = None
    cost_prices: Prices | None = None
    sales_multiplier: ModelMultiplier | None = None
    technical_parameters: CatalogParameters | None = None

    def parameter_changes(self):
        """只合并有变动的字段，嵌套配置则完整保存，供界面与线路直接复用。"""
        if self.technical_parameters is None:
            return dict.fromkeys(CatalogParameters.model_fields)
        return self.technical_parameters.model_dump(mode="json", include=self.technical_parameters.model_fields_set)


class ModelInput(ModelChanges):
    model_key: ModelKey
    name: str = Field(min_length=1, max_length=120)
    capabilities: list[Capability] = Field(default_factory=list, max_length=7 + len(AUDIO))


class ModelUpdate(ModelChanges):
    model_key: ModelKey | None = None
    name: str | None = Field(default=None, min_length=1, max_length=120)
    capabilities: list[Capability] | None = Field(default=None, max_length=7 + len(AUDIO))
    version: int = Field(ge=1, strict=True)


class PriceDraft(Input):
    version: int = Field(ge=1, strict=True)
    prices: SalesPrices
    sales_multiplier: ModelMultiplier
    confirm_price_conflicts: bool = False
    preview_token: str | None = Field(default=None, max_length=64)


def wire_prices(prices, multiplier=Decimal(1)):
    """仅输出规范价格字段，包含尚未配置或已停用的历史项。"""
    def scalar(item):
        value = item.get("credits_per_unit")
        result = {"unit": item["unit"], "unit_size": item["unit_size"], "enabled": item.get("enabled", True),
                  "credits_per_unit": decimal_string(Decimal(str(value)) * multiplier) if value is not None else None}
        if tiers := item.get("context_tiers"):
            result["context_tiers"] = [{"above_tokens": tier["above_tokens"], "credits_per_unit": decimal_string(
                Decimal(str(tier["credits_per_unit"])) * multiplier)} for tier in tiers]
        return result

    result = {}
    for key in ("image_generation", "image_edit", "video_generation", "video_edit", "embedding", "rerank", *AUDIO):
        value = prices.get(key)
        if value:
            result[key] = {**scalar(value), "specs": [{"key": item["key"], "label": item.get("label", ""),
                "unit_size": item["unit_size"], "credits_per_unit": decimal_string(
                    Decimal(str(item["credits_per_unit"])) * multiplier)} for item in value.get("specs", [])]}
    chat = {field: scalar(price) for key, field in CHAT_FIELDS.items() if (price := raw_chat_price(prices, key))}
    if chat:
        result["chat"] = chat
    return result


def raw_chat_price(prices, key):
    return (prices.get("chat") or {}).get(CHAT_FIELDS[key]) or prices.get(key)


def preserve_chat_context_tiers(previous, proposed):
    result = dict(proposed)
    for key in CHAT_FIELDS:
        row = preserve_context_tiers(raw_chat_price(previous, key), result.get(key))
        if row is not None:
            result[key] = row
    return result


def active_sources(db, model_id):
    return db.scalars(select(CatalogModelSource).where(CatalogModelSource.model_id == model_id,
                      CatalogModelSource.retired_at.is_(None)).order_by(CatalogModelSource.source,
                                                                       CatalogModelSource.source_key)).all()


def read_model(row, *, sources=()):
    return {"id": str(row.id), "name": row.name, "version": row.version,
            "model_key": row.model_key, "canonical_model_id": row.canonical_model_id,
            "technical_parameters": row.technical_parameters,
            "sources": [{"source": alias.source, "source_key": alias.source_key,
                         "source_metadata": alias.source_metadata} for alias in sources],
            "source_key": row.source_key, "source_metadata": row.source_metadata,
            "capabilities": row.capabilities, "prices": wire_prices(row.prices),
            "cost_prices": wire_prices(row.cost_prices), "sales_multiplier": decimal_string(row.sales_multiplier)}


def matching_mappings(db, row, *, lock=False):
    query = select(SiteModelProvider).where(SiteModelProvider.model_id == row.id,
                                           SiteModelProvider.deleted_at.is_(None)).order_by(SiteModelProvider.id)
    return db.scalars(query.with_for_update().execution_options(populate_existing=True) if lock else query).all()


def check_capabilities(capabilities, *price_tables):
    if len(set(capabilities)) != len(capabilities):
        raise HTTPException(422, "能力列表不能重复")
    if any(not set(wire_prices(prices)) <= set(capabilities) for prices in price_tables):
        raise HTTPException(422, "价格只能配置给标准模型已声明的能力")


@router.get("")
def list_models(q: str = Query("", max_length=120), capability: Capability | None = None,
                limit: int = Query(50, ge=1, le=200), offset: int = Query(0, ge=0),
                readiness: ReadinessFilter | None = None,
                order: Literal["asc", "desc"] = "asc", include_attention: bool = False,
                db=Depends(get_db), actor=Depends(site_admin)):
    name_order = CatalogModel.name.desc() if order == "desc" else CatalogModel.name.asc()
    stmt = select(CatalogModel).where(CatalogModel.retired_at.is_(None)).order_by(name_order, CatalogModel.id)
    if q.strip():
        search = q.strip().lower()
        stmt = stmt.where(or_(func.lower(CatalogModel.name).contains(search, autoescape=True),
                              CatalogModel.model_key.contains(search, autoescape=True)))
    if capability:
        if db.bind.dialect.name == "postgresql":
            from sqlalchemy import cast
            from sqlalchemy.dialects.postgresql import JSONB
            stmt = stmt.where(cast(CatalogModel.capabilities, JSONB).contains([capability]))
        else:
            entries = func.json_each(CatalogModel.capabilities).table_valued("value", joins_implicitly=True)
            stmt = stmt.where(select(entries.c.value).where(entries.c.value == capability).exists())
    summary = {}
    if readiness is None and not include_attention:
        total = db.scalar(select(func.count()).select_from(stmt.order_by(None).subquery()))
        page = db.scalars(stmt.limit(limit).offset(offset)).all()
        states = load_model_readiness(db, page)
    else:
        # 凭据解密与能力配置只能在应用层判断，先批量判定再分页保证 total 真实。
        models = db.scalars(stmt).all()
        states = load_model_readiness(db, models)
        attention = {"partial", "blocked"}
        if include_attention:
            summary["attention_total"] = sum(state["status"] in attention for state in states.values())
        statuses = attention if readiness == "attention" else {readiness}
        matching = models if readiness is None else [row for row in models if states[row.id]["status"] in statuses]
        total, page = len(matching), matching[offset:offset + limit]
    return {"items": [{**read_model(row), "readiness": states[row.id]} for row in page],
             "total": total, "limit": limit, "offset": offset, **summary}


@router.post("", status_code=201)
def create_model(payload: ModelInput, db=Depends(get_db), actor=Depends(site_admin)):
    name = payload.name.strip()
    if not name:
        raise HTTPException(422, "请填写标准模型名称")
    prices = payload.prices.stored() if payload.prices else {}
    costs = payload.cost_prices.stored() if payload.cost_prices else {}
    check_capabilities(payload.capabilities, prices, costs)
    settings_locked(db)
    if db.scalar(select(CatalogModel.id).where(CatalogModel.model_key == payload.model_key,
                                              CatalogModel.retired_at.is_(None))) is not None:
        raise HTTPException(409, {"code": "duplicate_model_key", "message": "标准模型标识已存在"})
    row = CatalogModel(model_key=payload.model_key, name=name, capabilities=payload.capabilities,
                       technical_parameters=payload.parameter_changes()
                       if payload.technical_parameters else {}, prices=prices, cost_prices=costs,
                       sales_multiplier=payload.sales_multiplier if payload.sales_multiplier is not None else Decimal(1))
    db.add(row)
    try:
        db.flush()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(409, {"code": "duplicate_model_key", "message": "标准模型标识已存在"}) from exc
    record(db, actor, "models.unified_model_created", "catalog_model", row.id, details={"fields": row.capabilities})
    db.commit()
    return read_model(row)


def _read_search_defaults(row) -> SearchDefaults:
    return SearchDefaults(embedding_model_id=row.embedding_model_id if row else None,
                          rerank_model_id=row.rerank_model_id if row else None,
                          version=row.version if row else 1)


def _validate_search_default(db, identifier: UUID, capability: Literal["embedding", "rerank"]):
    label = "Embedding" if capability == "embedding" else "Rerank"
    model = db.get(CatalogModel, identifier, populate_existing=True)
    if model is None or model.retired_at is not None or capability not in (model.capabilities or []):
        raise HTTPException(422, f"请选择支持 {label} 的标准模型")
    state = load_model_readiness(db, [model])[identifier]
    if not any(item["capability"] == capability and item["status"] == "ready" for item in state["capabilities"]):
        raise HTTPException(422, f"{label} 模型没有可用的供应商线路和有效价格")


@router.get("/search-defaults", response_model=SearchDefaults)
def read_search_defaults(db=Depends(get_db), actor=Depends(site_admin)):
    return _read_search_defaults(db.get(SearchModelSettings, 1, populate_existing=True))


@router.put("/search-defaults", response_model=SearchDefaults)
def update_search_defaults(payload: SearchDefaults, db=Depends(get_db), actor=Depends(site_admin)):
    # 与目录、定价及供应商写入采用相同锁顺序；测试或初始库无单例时也安全初始化。
    settings_locked(db)
    db.execute(text("INSERT INTO search_model_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING"))
    row = db.get(SearchModelSettings, 1, with_for_update=True, populate_existing=True)
    if payload.version != row.version:
        raise HTTPException(409, "检索模型设置已更新，请重新加载后保存")
    changes = []
    for capability in ("embedding", "rerank"):
        field = f"{capability}_model_id"
        previous, identifier = getattr(row, field), getattr(payload, field)
        if previous == identifier:
            continue
        if identifier is not None:
            _validate_search_default(db, identifier, capability)
        changes.append((field, previous, identifier))
    if changes:
        row.version += 1
        for field, previous, identifier in changes:
            setattr(row, field, identifier)
            record(db, actor, "models.search_default_updated", "search_model_settings", 1,
                   details={"fields": [field], "previous_model_id": str(previous) if previous else None,
                            "model_id": str(identifier) if identifier else None, "version": row.version})
    result = _read_search_defaults(row)
    db.commit()
    return result


@router.get("/{identifier}")
def load_model(identifier: UUID, db=Depends(get_db), actor=Depends(site_admin)):
    row = get_model(db, identifier)
    return {**read_model(row, sources=active_sources(db, row.id)), **read_readiness_detail(db, row)}


@router.put("/{identifier}")
def update_model(identifier: UUID, payload: ModelUpdate, db=Depends(get_db), actor=Depends(site_admin)):
    settings_locked(db)
    row = get_model(db, identifier, version=payload.version)
    if payload.model_key is not None and payload.model_key != row.model_key:
        raise HTTPException(409, {"code": "immutable_model_key", "message": "标准模型标识不可更改"})
    name = row.name if payload.name is None else payload.name.strip()
    if not name:
        raise HTTPException(422, "请填写标准模型名称")
    if (payload.prices is not None and wire_prices(payload.prices.stored()) != wire_prices(row.prices)
            or payload.sales_multiplier is not None and payload.sales_multiplier != row.sales_multiplier):
        raise HTTPException(409, "请先预览并确认统一售价")
    costs = (preserve_chat_context_tiers(row.cost_prices, payload.cost_prices.stored())
             if payload.cost_prices is not None else row.cost_prices)
    capabilities = row.capabilities if payload.capabilities is None else payload.capabilities
    parameters = row.technical_parameters
    if "technical_parameters" in payload.model_fields_set:
        # 保留明确清空的字段：与来源基线不同的人工未知值不可被下一次检查悄悄填回。
        changes = payload.parameter_changes()
        parameters = {**parameters, **changes}
        try:
            CatalogParameters.model_validate(parameters)
        except ValidationError as exc:
            raise HTTPException(422, str(exc.errors()[0]["msg"]).removeprefix("Value error, ")) from exc
    dropped = set(row.capabilities) - set(capabilities)
    # 仅从公开源选择售价时可以先存基准价；尚未声明用途的模型不会因此启用。
    existing_drafts = set(wire_prices(row.prices)) - set(row.capabilities)
    check_capabilities([*capabilities, *(existing_drafts - set(capabilities))], row.prices)
    check_capabilities(capabilities, costs)
    for mapping in matching_mappings(db, row, lock=True):
        if ((mapping.enabled and dropped.intersection(mapping.capabilities or row.capabilities))
                 or not set(mapping.capabilities or []) <= set(capabilities)
                or dropped.intersection(wire_prices(mapping.legacy_prices))):
            raise HTTPException(409, "请先停用或调整仍依赖此能力的供应商映射")
    row.name, row.capabilities, row.cost_prices = name, capabilities, costs
    row.technical_parameters = parameters
    row.version += 1
    record(db, actor, "models.unified_model_updated", "catalog_model", row.id)
    db.commit()
    return read_model(row, sources=active_sources(db, row.id))


def preview_state(row, mappings, payload, connection_versions):
    proposed = preserve_chat_context_tiers(row.prices, payload.prices.stored())
    before_base, after_base = wire_prices(row.prices), wire_prices(proposed)
    # 目录可预先保存尚未启用能力的售价；编辑其它能力时不能改写或丢弃待用价格。
    staged = set(before_base) - set(row.capabilities)
    if any(key in after_base and before_base[key] != after_base[key] for key in staged):
        raise HTTPException(422, "尚未启用的能力不能修改售价，请先启用相应能力")
    check_capabilities([*row.capabilities, *staged], proposed)
    if "chat" in staged:
        proposed = {**proposed, **{key: value for key in CHAT_FIELDS if (value := raw_chat_price(row.prices, key))}}
    proposed.update({key: row.prices[key] for key in staged - {"chat"}})
    before = wire_prices(row.prices, row.sales_multiplier)
    after = wire_prices(proposed, payload.sales_multiplier)
    items = [{"capability": cap, "old_price": before.get(cap), "new_price": after.get(cap),
              "affected_mappings": [str(m.id) for m in mappings if cap in (m.capabilities or row.capabilities)]}
             for cap in row.capabilities if cap in before or cap in after]
    conflicts = [{"mapping_id": str(mapping.id), "legacy_price": value, "proposed_price": after.get(cap), "kind": cap}
                 for mapping in mappings for cap, value in wire_prices(mapping.legacy_prices).items()]
    data = {"model_id": str(row.id), "version": row.version, "prices": proposed,
            "multiplier": decimal_string(payload.sales_multiplier), "items": items, "legacy_conflicts": conflicts,
            "mappings": [[str(mapping.id), mapping.version, str(mapping.connection_id),
                          connection_versions.get(mapping.connection_id)] for mapping in mappings]}
    token = sha256(json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    return {"items": items, "legacy_conflicts": conflicts, "requires_confirmation": bool(conflicts),
            "preview_token": token}, proposed


@router.post("/{identifier}/price-preview")
def preview(identifier: UUID, payload: PriceDraft, db=Depends(get_db), actor=Depends(site_admin)):
    row = get_model(db, identifier)
    if row.version != payload.version:
        raise HTTPException(409, "模型价格已更新，请重新加载")
    mappings = matching_mappings(db, row)
    connection_ids = {mapping.connection_id for mapping in mappings}
    connections = {conn.id: conn for conn in db.scalars(select(ModelConnection).where(
        ModelConnection.id.in_(connection_ids)))} if connection_ids else {}
    result, proposed = preview_state(row, mappings, payload, {identifier: conn.version for identifier, conn in connections.items()})
    lines = describe_lines(row, [(mapping, connections.get(mapping.connection_id)) for mapping in mappings])
    return {**result, "pricing_comparison": pricing_comparison(
        row, lines, proposed_prices=proposed, proposed_multiplier=payload.sales_multiplier)}


@router.post("/{identifier}/price-apply")
def apply_prices(identifier: UUID, payload: PriceDraft, db=Depends(get_db), actor=Depends(site_admin)):
    settings_locked(db)
    row = get_model(db, identifier, version=payload.version)
    mappings = matching_mappings(db, row, lock=True)
    connection_ids = {mapping.connection_id for mapping in mappings}
    connection_versions = dict(db.execute(select(ModelConnection.id, ModelConnection.version).where(
        ModelConnection.id.in_(connection_ids))).tuples().all()) if connection_ids else {}
    result, proposed = preview_state(row, mappings, payload, connection_versions)
    if result["requires_confirmation"] and (not payload.confirm_price_conflicts or payload.preview_token != result["preview_token"]):
        raise HTTPException(409, "存在旧售价，请重新预览并明确确认后再应用")
    if payload.preview_token is not None and payload.preview_token != result["preview_token"]:
        raise HTTPException(409, "价格预览已失效，请重新预览后应用")
    after = wire_prices(proposed)
    for mapping in mappings:
        before = {**wire_prices(row.prices), **wire_prices(mapping.legacy_prices)}
        if mapping.enabled:
            supported = mapping.capabilities or row.capabilities
            for key in set(before).intersection(supported):
                current, target = before[key], after.get(key)
                if key == "chat":
                    active, usable = _chat_price_usable(current), _chat_price_usable(target)
                else:
                    active = current["enabled"]
                    usable = bool(target and target["enabled"])
                    if usable and current.get("unit") == target.get("unit") == "spec":
                        usable = {spec["key"] for spec in current["specs"]} <= {spec["key"] for spec in target["specs"]}
                if active and not usable:
                    raise HTTPException(409, "当前价格将使启用映射失去可用报价；请补齐价格或先停用相应映射")
        if mapping.legacy_prices:
            mapping.legacy_prices = {}
    row.prices, row.sales_multiplier = proposed, payload.sales_multiplier
    row.version += 1
    record(db, actor, "models.unified_prices_updated", "catalog_model", row.id,
           details={"fingerprint": result["preview_token"], "count": len(result["legacy_conflicts"]), "version": row.version})
    db.commit()
    return read_model(row)


def _chat_price_usable(chat):
    return bool(chat and all((price := chat.get(key)) and price["enabled"] and price["credits_per_unit"] is not None
                             for key in ("input_tokens", "output_tokens")) and
                all(price["enabled"] and price["credits_per_unit"] is not None for price in chat.values()))


@router.get("/{identifier}/usage")
def read_usage(identifier: UUID, limit: int = Query(50, ge=1, le=200), offset: int = Query(0, ge=0),
               db=Depends(get_db), actor=Depends(site_admin)):
    get_model(db, identifier)
    return read_usage_events(db, model_id=identifier, limit=limit, offset=offset)
