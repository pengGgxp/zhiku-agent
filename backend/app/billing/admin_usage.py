"""站点用量与实际消费的只读对账，不参与计价或扣款。"""

from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal
from itertools import islice
import re
from uuid import UUID, uuid5

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, select, tuple_

from app.billing.amounts import parse_decimal
from app.billing.catalog_prices import CAPABILITIES, CHAT
from app.model_catalog.audio import AUDIO, METERS
from app.identity.site_auth import site_admin
from app.infra.db import get_db
from app.models import BillingSnapshot, CatalogModel, CreditLedgerEntry, ModelUsageRequest, SiteModelProvider, UsageEvent

router = APIRouter(prefix="/site/admin", tags=["site-admin-usage"], dependencies=[Depends(site_admin)])

MODEL_CAPABILITIES = (*CHAT, *CAPABILITIES[1:])
CHAT_FORMULAS = ("model_decimal_v1", "model_cache_decimal_v1", "model_tools_decimal_v1", "model_request_v2")
CATALOG_FORMULA = "catalog_usage_v1"
CONSUMPTION_KINDS = ("usage_settlement", "storage_package_purchase")
SAFE_CAPABILITIES = (*MODEL_CAPABILITIES, "model_tokens", "web_search", "web_fetch", "ocr_pages",
                     "embedding_tokens", "cloud_computer", "storage_package")
UNITS = {"tokens", "requests", "free", "images", "spec", "calls", "pages", "seconds", *METERS}
CACHE_STATUSES = ("missing", "reported", "invalid")
BATCH_SIZE = 200


def as_uuid(value):
    if isinstance(value, UUID):
        return value
    if not isinstance(value, str) or len(value) != 36:
        return None
    try:
        return UUID(value)
    except ValueError:
        return None


def obj(value):
    return value if isinstance(value, dict) else {}


def credit_string(value):
    if value is None:
        return None
    if not value:
        return "0"
    rendered = format(value, "f")
    return rendered.rstrip("0").rstrip(".") if "." in rendered else rendered


def utc(value):
    return value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)


def within(column, start, end):
    return [test for test in (column >= start if start is not None else None,
                              column < end if end is not None else None) if test is not None]


def window(from_date: datetime | None = None, to_date: datetime | None = None):
    if any(value is not None and value.utcoffset() is None for value in (from_date, to_date)):
        raise HTTPException(422, "时间参数必须包含时区")
    try:
        start = utc(from_date) if from_date is not None else None
        end = utc(to_date) if to_date is not None else None
    except (ValueError, OverflowError) as exc:
        raise HTTPException(422, "时间参数超出范围") from exc
    if start is not None and end is not None and start >= end:
        raise HTTPException(422, "开始时间必须早于结束时间")
    return start, end


def batches(rows) -> Iterator[list]:
    while chunk := list(islice(rows, BATCH_SIZE)):
        yield chunk


def model_events(model_id=None, start=None, end=None):
    frozen_model = UsageEvent.policy_snapshot["model_id"].as_string()
    if model_id is not None:
        # 保留旧模型用量 API 的冻结 ID 查询范围。
        scope = frozen_model == str(model_id)
    else:
        scope = UsageEvent.capability.in_(MODEL_CAPABILITIES)
    return select(UsageEvent).where(scope, *within(UsageEvent.created_at, start, end))


def event_model(event):
    raw = obj(event.policy_snapshot).get("model_id")
    model_id = as_uuid(raw)
    return model_id if model_id is not None and raw == str(model_id) else None


def event_cost(event):
    # 只读取实测结算写出的金额，不从费率或当前配置反推。
    try:
        cost = parse_decimal(obj(event.policy_snapshot).get("cost_credits"))
        if 0 <= cost < Decimal("1e24") and cost == cost.quantize(Decimal("0.0001")):
            return cost
    except (ValueError, ArithmeticError):
        pass
    return None


def event_measurement(event):
    frozen = obj(event.policy_snapshot)
    unit, spec = frozen.get("unit"), frozen.get("spec_key")
    unit = unit if isinstance(unit, str) and unit in UNITS else None
    spec = (spec if unit == "spec" and isinstance(spec, str) and len(spec) <= 120
            and re.fullmatch(r"[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+", spec) else None)
    return public_capability(event.capability), unit, spec


@dataclass(frozen=True)
class Charge:
    keys: tuple[str, ...]
    debt_id: UUID | None = None
    formula: str | None = None
    grouped: bool = False
    requires_debt: bool = False


def charge_for(event):
    """按各实际写入协议建立事件与唯一消费借记之间的关联。"""
    request, key = event.request_id, event.idempotency_key
    if request is None:
        return None
    frozen, metadata = obj(event.policy_snapshot), obj(event.metadata_json)
    formula = frozen.get("formula_version")
    if formula == CATALOG_FORMULA:
        if event.capability in AUDIO:
            operation = uuid5(request, f"audio:{event.account_id}")
            meter = frozen.get("unit")
            if meter not in METERS or key != f"audio:{operation}:{meter}":
                return None
            pending = "settlement_id" in metadata
            if pending and as_uuid(metadata["settlement_id"]) != operation:
                return None
            return Charge((f"catalog:{operation}:charge",), operation, formula, grouped=True, requires_debt=pending)
        if key != f"image:{request}:usage" and not key.startswith(f"usage:{request}:"):
            return None
        debt_id = uuid5(request, key)
        has_debt = "settlement_id" in metadata
        if has_debt and as_uuid(metadata["settlement_id"]) != debt_id:
            return None
        return Charge((f"catalog:{debt_id}:charge",), debt_id, formula, requires_debt=has_debt)
    if formula in CHAT_FORMULAS:
        model_key = re.fullmatch(rf"usage:{request}:model:[0-9]+:{re.escape(event.capability)}", key)
        tool_key = (event.capability in ("web_search", "web_fetch")
                    and key.startswith(f"usage:{request}:tool:") and as_uuid(key.split(":")[-1]))
        if not (model_key and event.capability in CHAT or tool_key and formula != "model_decimal_v1"):
            return None
        ledger_keys = (f"model:{request}:charge",)
        if formula == "model_decimal_v1":
            ledger_keys += (f"usage:{request}:legacy-model:charge",)
        return Charge(ledger_keys, request, formula, grouped=True, requires_debt=formula != "model_decimal_v1")
    if formula == "usage_decimal_v1" and key.startswith(f"usage:{request}:"):
        return Charge((f"{key}:charge",))
    if (formula is None and event.capability in ("image_generation", "image_edit")
            and key == f"image:{request}:usage"):
        return Charge((f"image:{request}:charge",))
    if formula is None and event.capability == "cloud_computer" and key.startswith(f"cloud:{request}:usage:"):
        sequence = key.rsplit(":", 1)[-1]
        if sequence.isascii() and sequence.isdigit():
            return Charge((f"cloud:{request}:charge:{sequence}",))
    return None


def chat_group(event, charge):
    return event.account_id, event.request_id, charge.formula


def fetch_request_events(db, pairs):
    if not pairs:
        return ()
    stmt = select(UsageEvent).where(tuple_(UsageEvent.account_id, UsageEvent.request_id).in_(pairs))
    return db.scalars(stmt.execution_options(yield_per=BATCH_SIZE))


def reconcile(db, events):
    """对账使用整个原结算组，而非当前分页、模型或时间窗口的部分事件。"""
    charges = {event.id: charge_for(event) for event in events}
    groups = {chat_group(event, charge) for event in events if (charge := charges[event.id]) and charge.grouped}
    contributions = defaultdict(lambda: (Decimal(0), True))
    possible_groups = defaultdict(set)
    for sibling in fetch_request_events(db, {(account, request) for account, request, _ in groups}):
        charge = charge_for(sibling)
        if charge and charge.grouped:
            group = chat_group(sibling, charge)
            subtotal, valid = contributions[group]
            contributions[group] = (subtotal + sibling.credits, valid and sibling.credits >= 0)
            for key in charge.keys:
                possible_groups[(sibling.account_id, key)].add(group)

    debt_ids = {c.debt_id for c in charges.values() if c and c.debt_id is not None}
    debt = {row.request_id: row for row in db.scalars(select(ModelUsageRequest).where(
        ModelUsageRequest.request_id.in_(debt_ids)))} if debt_ids else {}
    ledger_keys = {key for c in charges.values() if c for key in c.keys}
    ledger = {row.idempotency_key: row for row in db.scalars(select(CreditLedgerEntry).where(
        CreditLedgerEntry.idempotency_key.in_(ledger_keys)))} if ledger_keys else {}

    results = {}
    for event in events:
        charge = charges[event.id]
        result = ("unknown", "unknown", None)
        if charge:
            total, valid = (contributions.get(chat_group(event, charge), (Decimal(0), False)) if charge.grouped
                            else (event.credits, event.credits >= 0))
            row = debt.get(charge.debt_id)
            if row and not valid_debt(row, event, charge, total):
                results[event.id] = result
                continue
            entries = [ledger[key] for key in charge.keys if key in ledger]
            if (valid and len(entries) == 1 and total > 0
                    and entries[0].kind == "usage_settlement" and entries[0].account_id == event.account_id
                    and entries[0].amount == -total and (row is None or row.status == "settled")
                    and (not charge.grouped or len(possible_groups[(event.account_id, entries[0].idempotency_key)]) == 1)):
                result = ("settled", "ledger", entries[0].id)
            elif valid and not entries:
                if total > 0 and row and row.status == "pending":
                    result = ("pending", "pending_request", None)
                elif total == 0 and (row and row.status == "settled" or row is None and not charge.requires_debt):
                    result = ("settled", "zero_charge", None)
        results[event.id] = result
    return results


def valid_debt(row, event, charge, total):
    if (row.account_id, row.formula_version, row.credits) != (event.account_id, charge.formula, total):
        return False
    if charge.formula == CATALOG_FORMULA:
        usage = obj(obj(row.billing_context).get("usage"))
        if event.capability in AUDIO:
            meters = (obj(row.billing_context).get("cost_meters") if event.policy_snapshot.get("cost_only")
                      else usage.get("meters"))
            return (as_uuid(usage.get("request_id")) == event.request_id and usage.get("capability") == event.capability
                    and obj(meters).get(event.policy_snapshot["unit"]) == event.units)
        return (as_uuid(usage.get("request_id")) == event.request_id and usage.get("usage_key") == event.idempotency_key
                and usage.get("capability") == event.capability)
    return True


def read_usage_events(db, *, model_id=None, start=None, end=None, limit=50, offset=0):
    """读取用量明细，也供旧模型详情端点复用。"""
    stmt = model_events(model_id, start, end)
    total = db.scalar(select(func.count()).select_from(stmt.subquery()))
    events = (db.scalars(stmt.order_by(UsageEvent.created_at.desc(), UsageEvent.id.desc()).limit(limit).offset(offset)).all()
              if offset < total else [])
    settlements = reconcile(db, events)
    mapping_ids = {line_id(event) for event in events} - {None}
    # 历史事件限定 ID 才可识别归档；只读归档标志，不跨用当前连接或价目。
    archived_at = dict(db.execute(select(SiteModelProvider.id, SiteModelProvider.deleted_at).where(
        SiteModelProvider.id.in_(mapping_ids)).execution_options(include_deleted=True)).tuples().all()) if mapping_ids else {}
    items = []
    for event in events:
        status, source, ledger_id = settlements[event.id]
        frozen = obj(event.policy_snapshot)
        metadata = obj(event.metadata_json)
        cost = event_cost(event)
        mapping_id = line_id(event)
        line_status = ("unknown" if mapping_id not in archived_at else
                       "archived" if archived_at[mapping_id] is not None else "active")
        capability, unit, spec = event_measurement(event)
        items.append({
            "id": str(event.id), "account_id": str(event.account_id), "request_id": str_id(event.request_id),
            "model_id": str_id(event_model(event)), "capability": capability,
            "units": event.units, "unit": unit, "spec_key": spec,
            "credits": credit_string(event.credits), "cost_credits": credit_string(cost),
            "gross_margin_credits": credit_string(event.credits - cost) if status == "settled" and cost is not None else None,
            "mapping_id": str_id(mapping_id), "connection_id": str_id(as_uuid(frozen.get("connection_id"))),
            "line_status": line_status,
            "line_archived_at": utc(archived_at[mapping_id]).isoformat() if line_status == "archived" else None,
            "settlement_status": status, "settlement_source": source, "ledger_entry_id": str_id(ledger_id),
            **{key: metadata[key] for key in ("cache_status", "cache_creation_status")
               if metadata.get(key) in CACHE_STATUSES},
            **{key: frozen[key] for key in ("context_input_tokens", "sale_context_above_tokens", "cost_context_above_tokens")
               if key in frozen and (frozen[key] is None or type(frozen[key]) is int and frozen[key] >= 0)},
            "created_at": utc(event.created_at).isoformat(),
        })
    return {"items": items, "total": total, "limit": limit, "offset": offset}


def line_id(event):
    mapping = as_uuid(obj(event.policy_snapshot).get("mapping_id"))
    if mapping is None and event.capability in ("image_generation", "image_edit") and event.request_id is not None:
        if obj(event.policy_snapshot).get("formula_version") is None and event.idempotency_key == f"image:{event.request_id}:usage":
            # 老图片写入的这个 metadata.model_id 是线路 ID，不是标准模型 ID。
            return as_uuid(obj(event.metadata_json).get("model_id"))
    return mapping


def str_id(identifier):
    return str(identifier) if identifier is not None else None


def public_capability(value):
    return value if isinstance(value, str) and value in SAFE_CAPABILITIES else None


class Totals:
    def __init__(self):
        self.events = 0
        self.calls = 0
        self.counts = dict.fromkeys(("settled", "pending", "unknown"), 0)
        self.credits = dict.fromkeys(self.counts, Decimal(0))
        self.units = defaultdict(int)
        self.covered = 0
        self.covered_cost = Decimal(0)
        self.covered_revenue = Decimal(0)

    def add(self, event, status, *, new_call):
        self.events += 1
        self.calls += new_call
        self.counts[status] += 1
        self.credits[status] += event.credits
        self.units[event_measurement(event)] += event.units
        if status == "settled" and (cost := event_cost(event)) is not None:
            self.covered += 1
            self.covered_cost += cost
            self.covered_revenue += event.credits

    def read(self):
        return {"events": self.events, "model_calls": self.calls,
                "usage_units": [{"capability": key[0], "unit": key[1], "spec_key": key[2], "units": self.units[key]}
                                for key in sorted(self.units, key=lambda parts: tuple(part or "" for part in parts))],
                **{f"{key}_events": value for key, value in self.counts.items()},
                **{f"{key}_credits": credit_string(value) for key, value in self.credits.items()},
                "cost_covered_events": self.covered, "settled_without_cost_events": self.counts["settled"] - self.covered,
                "covered_settled_credits": credit_string(self.covered_revenue) if self.covered else None,
                "covered_cost_credits": credit_string(self.covered_cost) if self.covered else None,
                "covered_gross_margin_credits": credit_string(self.covered_revenue - self.covered_cost) if self.covered else None}


def call_identity(event):
    if event.units <= 0:
        return None
    if event.capability not in CHAT:
        if event.capability in AUDIO:
            return (event.account_id, event.request_id, "audio") if event.request_id else None
        # 老 embedding_tokens 混有多种文档处理流程，不能当独立模型调用计数。
        return event.id if event.capability in CAPABILITIES[1:] else None
    if event.request_id is None:
        return None
    match = re.fullmatch(rf"usage:{event.request_id}:model:([0-9]+):{re.escape(event.capability)}", event.idempotency_key)
    if match:
        return event.account_id, event.request_id, match[1]
    # 不把没有调用凭据的历史 Token 分项推成多次调用。
    return None


def usage_totals(db, *, model_id=None, start=None, end=None, group_models=False):
    overall = Totals()
    models = defaultdict(Totals)
    calls, group_calls = set(), set()
    stmt = model_events(model_id, start, end).execution_options(yield_per=BATCH_SIZE)
    for events in batches(db.scalars(stmt)):
        results = reconcile(db, events)
        for event in events:
            model = event_model(event)
            call = call_identity(event)
            # 非聊天计量事件的 ID 已唯一，不另存一份大集合。
            single = isinstance(call, UUID)
            new_call = single or (call is not None and call not in calls)
            if new_call and not single:
                calls.add(call)
            status = results[event.id][0]
            overall.add(event, status, new_call=new_call)
            if group_models:
                group_key = (model, call)
                new_group_call = single or (call is not None and group_key not in group_calls)
                if new_group_call and not single:
                    group_calls.add(group_key)
                models[model].add(event, status, new_call=new_group_call)
    return overall.read(), models


def measurement_gaps(db, *, model_id=None, start=None, end=None):
    stmt = select(BillingSnapshot.status, func.count()).where(
        BillingSnapshot.status.in_(("usage_missing", "outcome_unknown")), *within(BillingSnapshot.created_at, start, end))
    if model_id is not None:
        stmt = stmt.where(BillingSnapshot.context["model_id"].as_string() == str(model_id))
    counts = dict(db.execute(stmt.group_by(BillingSnapshot.status)).tuples().all())
    return {key: counts.get(key, 0) for key in ("usage_missing", "outcome_unknown")}


def consumption_rows(*, account_id=None, start=None, end=None):
    stmt = select(CreditLedgerEntry).where(CreditLedgerEntry.kind.in_(CONSUMPTION_KINDS), CreditLedgerEntry.amount < 0,
                                          *within(CreditLedgerEntry.created_at, start, end))
    if account_id is not None:
        stmt = stmt.where(CreditLedgerEntry.account_id == account_id)
    return stmt


def ledger_request(entry):
    """选出可用于反查计量的范围；不把原始账本键返回给客户端。"""
    metadata = obj(entry.metadata_json)
    parts = entry.idempotency_key.split(":")
    if entry.kind == "storage_package_purchase":
        return as_uuid(parts[2]) if len(parts) == 3 and parts[0] == "storage" and as_uuid(parts[1]) == entry.account_id else None
    if parts[0] == "catalog":
        request = as_uuid(metadata.get("request_id"))
        key = metadata.get("usage_key")
        if request and isinstance(key, str) and len(key) <= 200 and entry.idempotency_key == f"catalog:{uuid5(request, key)}:charge":
            return request
        return None
    if parts[0] in ("model", "usage", "image", "cloud") and len(parts) >= 3 and "charge" in parts[2:]:
        return as_uuid(parts[1])
    return None


def ledger_models(db, entries):
    models = defaultdict(set)
    entry_ids = {row.id for row in entries}
    pairs = {(row.account_id, request) for row in entries if row.kind == "usage_settlement"
             and (request := ledger_request(row))}
    for events in batches(iter(fetch_request_events(db, pairs))):
        # 请求可含多轮和不同模型；只返回确实由该笔扣款覆盖的冻结模型。
        models_in_batch = [event for event in events if event_model(event) is not None]
        settlements = reconcile(db, models_in_batch)
        for event in models_in_batch:
            ledger_id = settlements[event.id][2]
            if ledger_id in entry_ids:
                models[ledger_id].add(str(event_model(event)))
    return models


def read_ledger_row(row, models):
    capability = ("storage_package" if row.kind == "storage_package_purchase"
                  else public_capability(obj(row.metadata_json).get("capability")))
    return {"id": str(row.id), "account_id": str(row.account_id), "kind": row.kind,
            "amount": credit_string(row.amount), "balance_after": credit_string(row.balance_after),
            "capability": capability, "request_id": str_id(ledger_request(row)),
            "model_ids": sorted(models.get(row.id, ())), "created_at": utc(row.created_at).isoformat()}


@router.get("/model-usage")
def list_model_usage(model_id: UUID | None = None, limit: int = Query(50, ge=1, le=200), offset: int = Query(0, ge=0),
                     dates=Depends(window), db=Depends(get_db)):
    start, end = dates
    summary, models = usage_totals(db, model_id=model_id, start=start, end=end, group_models=True)
    page = sorted(models, key=lambda model: (-models[model].events, model is None, str(model)))[offset:offset + limit]
    names = dict(db.execute(select(CatalogModel.id, CatalogModel.name).where(CatalogModel.id.in_(set(page) - {None}))).tuples().all()) if page else {}
    return {"summary": summary, "measurement_gaps": measurement_gaps(db, model_id=model_id, start=start, end=end),
            "items": [{"model_id": str_id(model), "model_name": names.get(model), **models[model].read()} for model in page],
            "total": len(models), "limit": limit, "offset": offset}


@router.get("/model-usage/events")
def list_model_usage_events(model_id: UUID | None = None, limit: int = Query(50, ge=1, le=200),
                            offset: int = Query(0, ge=0), dates=Depends(window), db=Depends(get_db)):
    return read_usage_events(db, model_id=model_id, start=dates[0], end=dates[1], limit=limit, offset=offset)


@router.get("/consumption")
def list_consumption(model_id: UUID | None = None, account_id: UUID | None = None, limit: int = Query(50, ge=1, le=200),
                     offset: int = Query(0, ge=0), dates=Depends(window), db=Depends(get_db)):
    stmt = consumption_rows(account_id=account_id, start=dates[0], end=dates[1])
    ordered = stmt.order_by(CreditLedgerEntry.created_at.desc(), CreditLedgerEntry.id.desc())
    if model_id is None:
        scope = stmt.subquery()
        total, consumed = db.execute(select(func.count(), func.sum(-scope.c.amount))).one()
        entries = db.scalars(ordered.limit(limit).offset(offset)).all() if offset < total else []
        models = ledger_models(db, entries)
        items = [read_ledger_row(row, models) for row in entries]
    else:
        consumed, total, items = Decimal(0), 0, []
        model = str(model_id)
        for entries in batches(db.scalars(ordered.execution_options(yield_per=BATCH_SIZE))):
            models = ledger_models(db, entries)
            for row in entries:
                if model in models.get(row.id, ()):
                    if offset <= total < offset + limit:
                        items.append(read_ledger_row(row, models))
                    consumed -= row.amount
                    total += 1
    return {"items": items, "total": total, "limit": limit, "offset": offset,
            "consumed_credits": credit_string(consumed or Decimal(0))}
