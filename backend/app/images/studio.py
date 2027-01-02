"""用户图片工作台：仅展示授权模型，按实际账号和规格报价。"""
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from hashlib import sha256
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select, update, or_

from app.billing.amounts import amount, decimal_string, exact_charge
from app.billing.catalog_prices import resolve_model_quote
from app.billing.workspace import context_for_workspace, multiplier
from app.identity.auth import aware, get_access
from app.infra.db import get_db
from app.models import ImageModelSettings, ImageTask
from .schemas import ImageInput, StudioBatch, StudioEstimate
from .selection import CAPABILITIES, available_models, request_candidates, require_user_model, spec_key
from . import tasks
from .routes import refresh_task
from .prompts import router as prompt_router

router = APIRouter(prefix="/image-studio", tags=["images"])
router.include_router(prompt_router)


@router.get("/models")
def models(db=Depends(get_db), access=Depends(get_access)):
    settings = db.get(ImageModelSettings, 1)
    result = []
    for option, model, routes, opened in available_models(db, access):
        op = option.operation
        default = routes[0][1].default_for(op)
        specs = [{"size": size, "quality": quality, "max_count": config.max_count,
                  "max_references": config.max_references, "ratio": config.protocol == "gemini"}
                 for (size, quality), (_, config, _) in opened.items()]
        specs.sort(key=lambda spec: (spec["size"], spec["quality"]) != default)
        result.append({"operation": op, "model_id": str(model.id), "model_name": model.name,
                       "description": option.description, "specs": specs,
                       "is_default": getattr(settings, f"{op}_model_id", None) == model.id})
    return {"models": result}


def estimate(db, access, payload, context):
    require_user_model(db, payload)
    size, quality, routes = request_candidates(db, access.user_id, payload)
    primary = routes[0][0]
    price = resolve_model_quote(db, access.user_id, primary.model_id, CAPABILITIES[payload.operation],
                                context=context, mapping_id=primary.mapping_id, spec_key=spec_key(size, quality))
    return amount(exact_charge(payload.count, price) * multiplier(context))


@router.post("/quote")
def quote(payload: StudioEstimate, db=Depends(get_db), access=Depends(get_access)):
    context = context_for_workspace(db, access.user_id)
    prices = {}
    for item in payload.items:
        key = item.model_dump_json()
        if key not in prices:
            prices[key] = estimate(db, access, item, context)
    amounts = [prices[item.model_dump_json()] for item in payload.items]
    return {"total_credits": decimal_string(sum(amounts)), "credits": list(map(decimal_string, amounts))}


def studio_rows(access):
    return select(ImageTask).where(ImageTask.account_id == access.user_id,
        ImageTask.actor_user_id == access.user_id).execution_options(populate_existing=True)


def board_item(row):
    model_id = row.snapshot.get("standard_model_id")
    return {**tasks.read(row), "settings": {**row.payload, "model_id": model_id},
            "model_name": row.snapshot.get("studio_model_name") or model_id or "历史模型"}


def batch_rows(db, access, keys):
    return db.scalars(studio_rows(access).where(or_(
        ImageTask.agent_tool_execution_id.in_([UUID(key) for key in keys]),
        *(ImageTask.idempotency_key.like(f"studio:{key}:%") for key in keys)
    )).order_by(ImageTask.idempotency_key)).all()


@router.get("/batches")
def history(offset: int = 0, db=Depends(get_db), access=Depends(get_access), work_id: UUID | None = None):
    """按整批分页，避免截断同一批中的作品。"""
    if offset < 0:
        raise HTTPException(422, "历史位置无效")
    first = studio_rows(access).where(or_(ImageTask.idempotency_key.like("studio:%:0"),
        ImageTask.agent_tool_execution_id.is_not(None))).order_by(
        ImageTask.created_at.desc(), ImageTask.id.desc()).offset(offset).limit(21)
    if work_id:
        first = first.where(ImageTask.workbench_work_id == work_id)
    heads = db.execute(first.with_only_columns(ImageTask.idempotency_key, ImageTask.agent_tool_execution_id)).all()
    keys = [tasks.batch_key(row) for row in heads[:20]]
    rows = batch_rows(db, access, keys) if keys else []
    return {"items": [board_item(row) for row in sorted(rows, key=lambda row: keys.index(tasks.batch_key(row)))],
            "next_offset": offset + 20 if len(heads) > 20 else None}


@router.get("/batches/{key}")
def batch(key: UUID, db=Depends(get_db), access=Depends(get_access)):
    rows = batch_rows(db, access, [str(key)])
    if not rows:
        raise HTTPException(404, "未找到这批任务")
    stale = datetime.now(timezone.utc) - timedelta(minutes=1)
    pending = []
    for row in rows:
        if row.status == "running":
            refresh_task(db, access, row)
    for row in rows:
        if row.agent_tool_execution_id is None and row.status in ("queued", "saving") and aware(row.updated_at) < stale:
            # 用条件更新合并多个标签页的恢复请求，避免每次轮询重复派发。
            changed = db.execute(update(ImageTask).where(
                ImageTask.id == row.id, ImageTask.status == row.status, ImageTask.updated_at < stale
            ).values(updated_at=datetime.now(timezone.utc)).execution_options(synchronize_session=False))
            if changed.rowcount:
                pending.append(row.id)
    if pending:
        db.commit()
        for identifier in pending:
            tasks.dispatch(identifier)
    return [board_item(row) for row in rows]


@router.post("/tasks", status_code=202)
def submit(payload: StudioBatch, db=Depends(get_db), access=Depends(get_access)):
    """整批核价后原子受理，每条任务独立结算，重发只恢复原批次。"""
    if any(not item.prompt.strip() for item in payload.items):
        raise HTTPException(422, "请填写画面描述或修改要求")
    key = payload.idempotency_key
    digest = sha256(payload.model_dump_json().encode()).hexdigest()
    items = [(ImageInput(operation=item.operation, **item.model_dump(exclude={"confirmed_credits"})),
              Decimal(item.confirmed_credits)) for item in payload.items]
    return [board_item(row) for row in tasks.admit(db, access, items, key, digest, studio=True, target=payload.target)]
