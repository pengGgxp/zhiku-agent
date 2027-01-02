"""工作台和会话工具共用的视频报价、受理和结算。"""
from decimal import Decimal
from typing import Literal
from uuid import UUID, uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from app.agent.tool_jobs import validate_owner
from app.billing.amounts import amount, decimal_string, exact_charge
from app.billing.credits import authorization_hold, ensure_account, settle_catalog_usage
from app.billing.workspace import context_for_workspace, multiplier, operation_snapshot
from app.files.assets import source
from app.workbench.contracts import task_fields
from app.workbench.works import versioned
from app.files.quotas import check_capacity
from app.model_catalog.video import specifications
from app.model_catalog.providers import lock_model_admission
from app.model_catalog.routing import resolve_candidates
from app.models import BillingSnapshot, CatalogModel, SiteModelProvider, VideoTask

LABELS = {"queued": "等待提交", "submitting": "正在提交", "running": "正在生成视频", "saving": "正在保存视频",
          "completed": "视频已保存", "failed": "生成失败", "cancelled": "已取消", "uncertain": "待核对生成结果",
          "save_failed": "保存失败", "paused": "暂时无法查询进度"}
ACTIVE = ("queued", "submitting", "running", "saving")


class Source(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    version: Literal[1]
    revision: str = Field(min_length=1, max_length=256)


class Options(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model_id: UUID
    seconds: int | None = Field(default=None, strict=True)
    size: str | None = None
    first_frame: Source | None = None
    reference_image: Source | None = None
    video: Source | None = None

    @property
    def capability(self):
        return "video_edit" if self.video else "video_generation"


class Submission(Options):
    prompt: str = Field(min_length=1, max_length=12000, pattern=r"\S")
    confirmed_credits: Decimal = Field(ge=0, decimal_places=4)


def combinations(model, lines):
    pairs = {}
    for line in lines:
        for spec in specifications(model, line.video_adapter):
            pair = pairs.setdefault((spec.size, spec.seconds), spec.public())
            pair["first_frame"] |= spec.first_frame
            pair["reference_image"] |= spec.reference_image
    return list(pairs.values())


def models(db, access):
    result = []
    published = select(SiteModelProvider.model_id).where(SiteModelProvider.enabled.is_(True),
                                                         SiteModelProvider.published.is_(True))
    query = select(CatalogModel).where(CatalogModel.retired_at.is_(None), CatalogModel.id.in_(published))
    for model in db.scalars(query.order_by(CatalogModel.name)):
        for capability in ("video_generation", "video_edit"):
            if capability not in (model.capabilities or []):
                continue
            try:
                lines = resolve_candidates(db, capability=capability, model_id=model.id, account_id=access.user_id)
            except HTTPException as exc:
                if exc.status_code != 503:
                    raise
                continue
            item = {"model_id": str(model.id), "name": model.name, "capability": capability}
            if capability == "video_generation":
                specs = combinations(model, lines)
                item.update(specs=specs, sizes=list(dict.fromkeys(s["size"] for s in specs)),
                            seconds=list(dict.fromkeys(s["seconds"] for s in specs)),
                            first_frame=any(s["first_frame"] for s in specs),
                            reference_image=any(s["reference_image"] for s in specs))
            result.append(item)
    return {"models": result}


def source_file(db, access, payload, *, claim=False):
    ref = payload.get("video") or payload.get("first_frame") or payload.get("reference_image")
    if not ref:
        return None
    resource, version = source(db, access, "video", ref, claim=claim)
    if payload.get("video"):
        if version.content_type != "video/mp4":
            raise HTTPException(422, "原片请选择 MP4 视频")
    elif version.size_bytes > 20 * 1024**2:
        raise HTTPException(413, "单张参考图不能超过 20 MiB")
    elif version.content_type not in ("image/png", "image/jpeg", "image/webp"):
        raise HTTPException(422, "请选择 PNG、JPEG 或 WebP 图片")
    return resource, version


def route(db, access, options):
    lines = resolve_candidates(db, account_id=access.user_id, model_id=options.model_id,
                               capability=options.capability)
    if options.video:
        if options.first_frame or options.reference_image or options.seconds is not None or options.size is not None:
            raise HTTPException(422, "视频编辑仅需原片和提示词")
        return lines[0]
    if options.first_frame and options.reference_image:
        raise HTTPException(422, "首帧和参考图请选择一种")
    model = db.get(CatalogModel, options.model_id)
    for line in lines:
        for spec in specifications(model, line.video_adapter):
            if spec.supports(options.size, options.seconds, first_frame=bool(options.first_frame),
                             reference_image=bool(options.reference_image)):
                return line
    raise HTTPException(422, "当前模型不支持该时长、画面尺寸或素材组合，请重新选择")


def quote(db, access, options, **_):
    line = route(db, access, options)
    credits = amount(exact_charge(options.seconds or 1, line.sale_quote) *
                     multiplier(context_for_workspace(db, access.user_id)))
    return {"credits": decimal_string(credits)}


def read(row):
    return {**task_fields(row), "task_id": str(row.id), "status": row.status, "summary": row.error or LABELS[row.status],
            "active": row.status in ACTIVE, "model_name": row.snapshot["name"], "payload": row.payload,
            "credits": decimal_string(row.charged_credits if row.settled else row.held_credits), "settled": row.settled,
            "resource": row.resource, "created_at": row.created_at.isoformat(),
            "view_url": f"/video-studio?task={row.id}"}


def owned(db, access, identifier, lock=False):
    row = db.get(VideoTask, identifier, with_for_update=lock, populate_existing=True)
    if not row or row.account_id != access.user_id:
        raise HTTPException(404, "视频任务不存在")
    return row


def create(db, access, options, key, execution=None, request_id=None, *, target=None):
    from .tasks import dispatch

    payload = options.model_dump(mode="json", exclude_none=True, exclude={"confirmed_credits"})
    lookup = select(VideoTask).where(VideoTask.account_id == access.user_id, VideoTask.idempotency_key == key)
    if not db.scalar(lookup):
        source_file(db, access, payload)
    access = access.revalidate(db)
    validate_owner(db, execution, access, request_id=request_id)
    lock_model_admission(db)
    ensure_account(db, access.user_id)
    row = db.scalar(lookup)
    if row:
        if (row.payload != payload or row.agent_tool_execution_id != execution or
                row.workbench_work_id != (target.work_id if target else None) or
                row.workbench_version != (target.version if target else None)):
            raise HTTPException(409, "该请求已提交，请勿更改内容后重复使用")
    else:
        check_capacity(db, access.user_id, 1)
        if target:
            versioned(db, access, "video", target, lock=True)
        if any((payload.get(key) or {}).get("revision", "").startswith("wb:")
               for key in ("first_frame", "reference_image", "video")):
            source_file(db, access, payload)
        line = route(db, access, options)
        identifier = uuid4()
        bill = operation_snapshot(db, access.user_id, identifier, "video", capabilities=(options.capability,),
                                  model_id=line.model_id, mapping_id=line.mapping_id)
        held = amount(exact_charge(options.seconds or 1, bill.context["prices"][options.capability]) *
                      multiplier(bill.context))
        if held != options.confirmed_credits:
            raise HTTPException(409, "视频费用已变化，请重新确认")
        authorization_hold(db, access.user_id, access.user_id, identifier, held)
        row = VideoTask(id=identifier, account_id=access.user_id, session_hash=access.session_hash,
                        mapping_id=line.mapping_id, agent_tool_execution_id=execution, idempotency_key=key,
                        status="queued", payload=payload, held_credits=held,
                        snapshot={"name": line.model_name, "model": line.provider_model, "base_url": line.base_url,
                                  "protocol": line.api_protocol, "adapter": line.video_adapter,
                                  "connection_id": str(line.connection_id), "mapping_version": line.mapping_version,
                                  "capability": options.capability})
        if target:
            row.workbench_work_id, row.workbench_version = target.work_id, target.version
        db.add(row)
    db.commit()
    if row.status == "queued":
        dispatch(row.id)
    return read(row)


def settle(db, row, status, error=None):
    if row.settled:
        return
    bill = db.scalar(select(BillingSnapshot).where(BillingSnapshot.account_id == row.account_id,
                     BillingSnapshot.request_id == row.id, BillingSnapshot.event_key == "video").with_for_update())
    units = row.payload.get("seconds", 1) if status == "completed" else 0
    event = settle_catalog_usage(db, row.account_id, row.account_id, row.id, row.snapshot["capability"],
                                 units, bill, f"video:{row.id}:usage", {"task_id": str(row.id)}, hold=row.held_credits)
    row.status, row.error, row.charged_credits, row.settled = status, error, event.credits, True
