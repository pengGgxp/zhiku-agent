"""用户图片工作台：仅展示授权模型，按实际账号和规格报价。"""
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from hashlib import sha256
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select, update

from app.billing.amounts import amount, decimal_string, exact_charge
from app.billing.catalog_prices import resolve_model_quote
from app.billing.workspace import context_for_workspace, multiplier
from app.identity.auth import aware, get_access
from app.infra.db import get_db
from app.models import CatalogModel, ImageModelOption, ImageModelSettings, ImageTask
from app.billing.credits import ensure_account
from app.model_catalog.providers import lock_model_admission
from .schemas import ImageInput, StudioBatch, StudioEstimate
from .selection import CAPABILITIES, candidates, open_specs, request_candidates, require_user_model, spec_key
from . import tasks
from .routes import refresh_task
from .prompts import router as prompt_router

router = APIRouter(prefix="/image-studio", tags=["images"])
router.include_router(prompt_router)


@router.get("/models")
def models(db=Depends(get_db), access=Depends(get_access)):
    settings = db.get(ImageModelSettings, 1)
    result = []
    rows = select(ImageModelOption, CatalogModel).join(CatalogModel).where(
        ImageModelOption.enabled.is_(True), ImageModelOption.user_selectable.is_(True),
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


def batch_rows(db, access, key):
    return db.scalars(select(ImageTask).where(
        ImageTask.account_id == access.user_id, ImageTask.actor_user_id == access.user_id,
        ImageTask.idempotency_key.like(f"studio:{key}:%"),
    ).order_by(ImageTask.idempotency_key).execution_options(populate_existing=True)).all()


def board_item(row):
    return {**tasks.read(row), "settings": row.payload, "model_name": row.snapshot["studio_model_name"],
            "batch": row.idempotency_key.split(":")[1]}


@router.get("/batches/{key}")
def batch(key: UUID, db=Depends(get_db), access=Depends(get_access)):
    rows = batch_rows(db, access, key)
    if not rows:
        raise HTTPException(404, "未找到这批任务")
    stale = datetime.now(timezone.utc) - timedelta(minutes=1)
    pending = []
    for row in rows:
        if row.status == "running":
            refresh_task(db, access, row)
    for row in rows:
        if row.status in ("queued", "saving") and aware(row.updated_at) < stale:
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
    access = access.revalidate(db)
    references = {(ref.id, ref.version): ref for item in payload.items for ref in item.references}
    if references and not batch_rows(db, access, key):
        tasks.validate_references(db, access, references.values())
        access = access.revalidate(db)
    lock_model_admission(db)
    ensure_account(db, access.user_id)
    rows = batch_rows(db, access, key)
    if rows:
        if len(rows) != len(payload.items) or any(row.content_hash != digest for row in rows):
            raise HTTPException(409, "这批任务已提交，请勿更换内容重复提交")
        return [board_item(row) for row in rows]
    try:
        for index, item in enumerate(payload.items):
            request = ImageInput(operation=item.operation, **item.model_dump(exclude={"confirmed_credits"}))
            row = tasks.stage_task(db, access, request, f"studio:{key}:{index}",
                                   request.model_dump(mode="json"), digest, None, Decimal(item.confirmed_credits))
            row.snapshot = {**row.snapshot, "studio_model_name": db.get(CatalogModel, item.model_id).name}
            rows.append(row)
        db.commit()
    except Exception:
        db.rollback()
        raise
    result = [board_item(row) for row in rows]
    for row in rows:
        tasks.dispatch(row.id)
    return result
