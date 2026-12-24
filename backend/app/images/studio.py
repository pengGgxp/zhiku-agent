"""用户图片工作台：仅展示授权模型，按实际账号和规格报价。"""
from decimal import Decimal

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select

from app.billing.amounts import amount, decimal_string, exact_charge
from app.billing.catalog_prices import resolve_model_quote
from app.billing.workspace import context_for_workspace, multiplier
from app.identity.auth import get_access
from app.infra.db import get_db
from app.models import CatalogModel, ImageModelOption, ImageModelSettings
from .schemas import ImageInput, StudioQuote, StudioSubmit
from .selection import CAPABILITIES, candidates, open_specs, request_candidates, require_user_model, spec_key
from .tasks import create

router = APIRouter(prefix="/image-studio", tags=["images"])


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


@router.post("/quote")
def quote(payload: StudioQuote, db=Depends(get_db), access=Depends(get_access)):
    require_user_model(db, payload)
    size, quality, routes = request_candidates(db, access.user_id, payload)
    primary = routes[0][0]
    context = context_for_workspace(db, access.user_id)
    price = resolve_model_quote(db, access.user_id, primary.model_id, CAPABILITIES[payload.operation],
                                context=context, mapping_id=primary.mapping_id, spec_key=spec_key(size, quality))
    return {"total_credits": decimal_string(amount(exact_charge(payload.count, price) * multiplier(context)))}


@router.post("/tasks", status_code=202)
def submit(payload: StudioSubmit, db=Depends(get_db), access=Depends(get_access)):
    if not payload.prompt.strip():
        raise HTTPException(422, "请填写画面描述或修改要求")
    request = ImageInput(operation=payload.operation,
                         **payload.model_dump(exclude={"idempotency_key", "confirmed_credits"}))
    return create(db, access, request, str(payload.idempotency_key), confirmed_credits=Decimal(payload.confirmed_credits))
