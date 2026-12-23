"""注册图片任务和站点图片模型管理接口。"""
from datetime import datetime, timedelta, timezone
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select

from ..identity.auth import aware, get_access
from app.infra.db import get_db, sessionmaker
from ..models import CatalogModel, ImageModelOption, ImageModelSettings, ImageTask
from ..identity.site_auth import site_admin
from .schemas import CreateInput, ImageInput, ImageModelOptionInput, ImageModelOptionsInput, Resolution, SettingsInput
from .selection import CAPABILITIES, candidates, priced_spec, request_candidates, spec_key
from .tasks import create, dispatch, owned, read, save_outputs, settle

router = APIRouter(prefix="/image-tasks", tags=["images"])
admin_router = APIRouter(prefix="/site/admin/image-models", tags=["site-admin"])


@router.post("", status_code=202)
def submit(payload: CreateInput, db=Depends(get_db), access=Depends(get_access)):
    return create(db, access, ImageInput.model_validate(payload.model_dump(exclude={"idempotency_key"})),
        str(payload.idempotency_key))


@router.get("/by-request/{key}")
def by_request(key: UUID, db=Depends(get_db), access=Depends(get_access)):
    row = db.scalar(select(ImageTask).where(ImageTask.account_id == access.user_id,
        ImageTask.actor_user_id == access.user_id, ImageTask.idempotency_key == str(key)))
    if row is None:
        raise HTTPException(404, "图片请求尚未提交")
    if row.status in ("queued", "saving") and row.agent_tool_execution_id is None:
        dispatch(row.id)
    return read(row)


@router.get("/{identifier}")
def status(identifier: UUID, db=Depends(get_db), access=Depends(get_access)):
    row = owned(db, access, identifier)
    if row.status == "running":
        from ..agent.tool_jobs import owner_active
        live = row.agent_tool_execution_id and owner_active(db, row.agent_tool_execution_id)
        if not live and aware(row.updated_at) < datetime.now(timezone.utc) - timedelta(seconds=row.snapshot["timeout"] + 300):
            row = owned(db, access, identifier, True)
            if row.status == "running" and aware(row.updated_at) < datetime.now(timezone.utc) - timedelta(seconds=row.snapshot["timeout"] + 300):
                row.status, row.error = "uncertain", "图片生成结果尚未确认，请联系管理员核对，勿重复生成"
            db.commit()
    if row.status in ("queued", "saving") and row.agent_tool_execution_id is None:
        dispatch(identifier)
    return read(row)


@router.post("/{identifier}/cancel")
def cancel(identifier: UUID, db=Depends(get_db), access=Depends(get_access)):
    row = owned(db, access, identifier, True)
    row.cancel_requested = True
    if row.status == "queued":
        settle(db, row, 0)
        row.status = "cancelled"
    db.commit()
    return read(row)


@router.post("/{identifier}/retry-save")
def retry_save(identifier: UUID, db=Depends(get_db), access=Depends(get_access)):
    row = owned(db, access, identifier, True)
    if row.status != "save_failed":
        raise HTTPException(409, "此任务无需重试保存")
    row.status, row.error = "saving", None
    db.commit()
    if row.agent_tool_execution_id:
        # 保存重试只恢复文件交付，不会再次提交可能计费的生成请求。
        save_outputs(identifier, sessionmaker(bind=db.get_bind()))
        db.refresh(row)
    else:
        dispatch(identifier)
    return read(row)


@admin_router.get("")
def settings(db=Depends(get_db), actor=Depends(site_admin)):
    row = db.get(ImageModelSettings, 1)
    return {"version": row.version if row else 0,
        "generate_model_id": str(row.generate_model_id) if row and row.generate_model_id else None,
        "edit_model_id": str(row.edit_model_id) if row and row.edit_model_id else None}


def _locked_settings(db, version):
    from app.billing.pricing import settings_locked
    settings_locked(db)
    row = db.get(ImageModelSettings, 1, with_for_update=True, populate_existing=True)
    if version != (row.version if row else 0):
        raise HTTPException(409, "图片模型设置已更新，请重新加载")
    if row is None:
        row = ImageModelSettings(id=1, version=0)
        db.add(row)
    return row


def _image_config(db, actor, operation, identifier):
    try:
        quote, config = candidates(db, actor.id, operation, identifier, platform=True)[0]
    except HTTPException:
        return None
    return config if priced_spec(quote, *config.default_for(operation)) else None


@admin_router.get("/options")
def model_options(db=Depends(get_db), actor=Depends(site_admin)):
    row = db.get(ImageModelSettings, 1)
    # 以标准模型为单位复用保存时的线路、继承配置和默认报价校验。
    choices = []
    configs = {}
    models = select(CatalogModel).where(CatalogModel.retired_at.is_(None)).order_by(CatalogModel.name, CatalogModel.id)
    for model in db.scalars(models):
        for operation, capability in CAPABILITIES.items():
            if capability not in model.capabilities:
                continue
            config = _image_config(db, actor, operation, model.id)
            configs[operation, model.id] = config
            choices.append({"operation": operation, "model_id": str(model.id), "model_name": model.name,
                            "available": config is not None, "unavailable_reason": None if config else
                            "无可用报价，请检查线路、图片规格和默认规格售价"})
    options = []
    query = select(ImageModelOption, CatalogModel).join(CatalogModel).order_by(
        ImageModelOption.operation, ImageModelOption.sort_order, ImageModelOption.model_id)
    for item, model in db.execute(query):
        config = configs.get((item.operation, item.model_id))
        summary = None
        if config:
            size, quality = config.default_for(item.operation)
            summary = {"default_size": size, "default_quality": quality, "max_count": config.max_count,
                       "max_references": config.max_references, "specs": [
                           spec.model_dump(include={"operation", "size", "quality"})
                           for spec in config.specs if spec.operation == item.operation]}
        options.append({**ImageModelOptionInput.model_validate(item, from_attributes=True).model_dump(mode="json"),
                        "model_name": model.name, "capabilities": model.capabilities, "image_config": summary})
    return {"version": row.version if row else 0, "options": options, "candidates": choices}


@admin_router.put("/options")
def update_model_options(payload: ImageModelOptionsInput, db=Depends(get_db), actor=Depends(site_admin)):
    from app.operations.site_audit import record
    row = _locked_settings(db, payload.version)
    enabled = {(item.operation, item.model_id) for item in payload.options if item.enabled}
    for operation in CAPABILITIES:
        default = getattr(row, f"{operation}_model_id")
        if default and (operation, default) not in enabled:
            raise HTTPException(422, "请先更换或清除默认模型，再停用或移除该模型")
    existing = {(item.operation, item.model_id): item for item in db.scalars(select(ImageModelOption))}
    for item in payload.options:
        model = db.get(CatalogModel, item.model_id)
        if not model or model.retired_at or CAPABILITIES[item.operation] not in model.capabilities:
            raise HTTPException(422, "请选择支持对应图片操作的标准模型")
        if item.enabled and not _image_config(db, actor, item.operation, item.model_id):
            raise HTTPException(422, "请选择已启用并配置默认规格价格的图片模型")
        target = existing.pop((item.operation, item.model_id), None)
        if target is None:
            db.add(ImageModelOption(**item.model_dump()))
        else:
            for key, value in item.model_dump(exclude={"operation", "model_id"}).items():
                setattr(target, key, value)
    for removed in existing.values():
        db.delete(removed)
    row.version += 1
    record(db, actor, "image_models.updated", "image_model_settings", 1,
           details={"fields": ["options"], "version": row.version})
    db.commit()
    return model_options(db, actor)


@admin_router.put("")
def update_settings(payload: SettingsInput, db=Depends(get_db), actor=Depends(site_admin)):
    row = _locked_settings(db, payload.version)
    for operation in ("generate", "edit"):
        field = f"{operation}_model_id"
        identifier = getattr(payload, field)
        if field not in payload.model_fields_set:
            continue
        legacy_field = f"{operation}_legacy_mapping_id"
        # 保存同一个默认标准模型不能隐式解除待确认的历史价格绑定。
        if identifier is not None and identifier == getattr(row, field) and getattr(row, legacy_field):
            continue
        if identifier:
            if not _image_config(db, actor, operation, identifier):
                raise HTTPException(422, "请选择已启用并配置默认规格价格的图片模型")
            option = db.get(ImageModelOption, (operation, identifier))
            if option is None and not db.scalar(select(ImageModelOption.model_id).where(
                    ImageModelOption.operation == operation).limit(1)):
                # 首次配置该操作时，沿用原有默认模型设置入口。
                db.add(ImageModelOption(operation=operation, model_id=identifier))
            elif not option or not option.enabled:
                raise HTTPException(422, "请选择模型池中已启用的图片模型")
        setattr(row, legacy_field, None)
        setattr(row, field, identifier)
    row.version += 1
    from app.operations.site_audit import record
    record(db, actor, "image_models.updated", "image_model_settings", 1,
        details={"fields": ["generate_model_id", "edit_model_id"]})
    db.commit()
    return settings(db, actor)


@admin_router.post("/test-quote")
def test_quote(payload: ImageInput, db=Depends(get_db), actor=Depends(site_admin)):
    """预览当前管理员实际提交默认模型测试时的冻结金额，不受理任务。"""
    from app.billing.amounts import amount, decimal_string, exact_charge
    from app.billing.catalog_prices import resolve_model_quote
    from app.billing.workspace import context_for_workspace, multiplier

    if payload.model_id is not None or payload.count != 1 or payload.size is not None or payload.quality is not None:
        raise HTTPException(422, "请选择默认模型和规格测试一张图片")
    size, quality, options = request_candidates(db, actor.id, payload)
    primary = options[0][0]
    context = context_for_workspace(db, actor.id)
    price = resolve_model_quote(db, actor.id, primary.model_id, CAPABILITIES[payload.operation], context=context,
                                 mapping_id=primary.mapping_id, spec_key=spec_key(size, quality))
    credits = amount(exact_charge(1, price) * multiplier(context))
    return {"model_id": str(primary.model_id), "model_name": primary.model_name,
            "size": size, "quality": quality, "credits_per_image": decimal_string(credits)}


@admin_router.get("/tasks")
def admin_tasks(db=Depends(get_db), actor=Depends(site_admin)):
    rows = db.scalars(select(ImageTask).where(ImageTask.status.in_(("uncertain", "save_failed")))
        .order_by(ImageTask.created_at.desc()).limit(100))
    return [{**read(row), "account_id": str(row.account_id), "actor_user_id": str(row.actor_user_id),
        "upstream_request_id": row.upstream_request_id, "held_credits": str(row.held_credits),
        "requested_images": row.payload["count"]} for row in rows]


@admin_router.post("/tasks/{identifier}/resolve")
def resolve_task(identifier: UUID, payload: Resolution, db=Depends(get_db), actor=Depends(site_admin)):
    row = db.get(ImageTask, identifier, with_for_update=True, populate_existing=True)
    if not row or row.status != "uncertain" or row.settled:
        raise HTTPException(409, "此任务已处理或无需核对")
    if payload.confirmed_images > row.payload["count"]:
        raise HTTPException(422, "确认图片数不能超过请求张数")
    settle(db, row, payload.confirmed_images)
    row.status = "save_failed" if row.outputs else "failed"
    row.error = "生成费用已核对；如仍需图片，请先核对已交付结果"
    from app.operations.site_audit import record
    record(db, actor, "image_task.resolved", "image_task", identifier,
        details={"confirmed_images": payload.confirmed_images, "reason": payload.reason})
    db.commit()
    return read(row)
