"""管理可恢复的图片任务、供应商提交与精确结算。"""
import hashlib
import base64
import json
import logging
from datetime import datetime, timedelta, timezone
from fractions import Fraction
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import select

from ..identity.auth import Access
from app.workbench.contracts import task_fields
from app.workbench.works import versioned
from app.files.assets import source, PrivateVersion
from app.billing.amounts import amount, exact_charge
from app.billing.credits import authorization_hold, ensure_account, settle_legacy_images
from app.infra.db import SessionLocal
from app.model_catalog.providers import lock_model_admission
from app.model_catalog.routing import execute_with_fallback
from ..models import BillingSnapshot, CatalogModel, ImageTask
from .selection import CAPABILITIES, current_connection, request_candidates, spec_key, transport_snapshot

TERMINAL = {"completed", "partial", "failed", "cancelled", "uncertain", "save_failed"}
logger = logging.getLogger("app.image_tasks")


def batch_key(row):
    """兼容手动批次和以工具执行 ID 作为幂等键的单任务批次。"""
    if row.agent_tool_execution_id:
        return str(row.agent_tool_execution_id)
    if row.idempotency_key.startswith("studio:"):
        return row.idempotency_key.split(":")[1]


def read(row):
    labels = {"queued": "等待生成", "running": "正在生成图片", "saving": "正在保存图片", "completed": "图片已生成",
              "partial": "部分图片已生成", "failed": "图片未能生成", "cancelled": "已停止", "uncertain": "生成结果待确认", "save_failed": "图片已生成，保存未完成"}
    return {**task_fields(row), "task_id": str(row.id), "model_id": row.snapshot.get("standard_model_id"),
        "status": row.status, "summary": row.error or labels[row.status],
        "terminal": row.status in TERMINAL, "files": [o["resource"] for o in row.outputs if o.get("resource")],
        "credits": str(row.charged_credits), "cancel_requested": row.cancel_requested,
        "updated_at": row.updated_at.isoformat(),
        **({"batch": key, "view_url": f"/image-studio?batch={key}"} if (key := batch_key(row))
           else {"view_url": "/resources"})}


def tool_read(row):
    result = read(row)
    if row.status in ("failed", "cancelled", "uncertain", "save_failed"):
        result.update(error=result["summary"], error_code="image_" + row.status)
    if row.status not in TERMINAL or row.status == "uncertain":
        result.update(uncertain=True, error=result["summary"], error_code="image_result_uncertain")
    return result


def notify(row, callback):
    if callback:
        try:
            callback(read(row))
        except Exception:
            logger.warning("Image progress delivery deferred: %s", row.id)


def owned(db, access, identifier, lock=False):
    row = db.get(ImageTask, identifier, with_for_update=lock, populate_existing=True)
    if not row or row.actor_user_id != access.user_id:
        raise HTTPException(404, "图片任务不存在")
    return row


def dispatch(identifier):
    from ..tasks import process_image_task
    try:
        process_image_task.delay(str(identifier))
    except Exception:
        # 已持久化的排队任务可以安全地再次派发，Worker 只会领取一次。
        pass


def recover(factory=None, *, agent_only=False):
    """恢复文件交付或排队任务，不重放结果未确认的上游调用。"""
    from ..identity.auth import aware
    with (factory or SessionLocal)() as db:
        query = select(ImageTask).where(ImageTask.status.in_(("queued", "saving", "running")))
        if agent_only:
            query = query.where(ImageTask.agent_tool_execution_id.is_not(None))
        rows = db.scalars(query.with_for_update(skip_locked=True)).all()
        pending = []
        saving = []
        for row in rows:
            if row.agent_tool_execution_id:
                from ..agent.tool_jobs import owner_active
                active = owner_active(db, row.agent_tool_execution_id)
                if row.status == "queued" and not active:
                    settle(db, row, 0)
                    row.status, row.cancel_requested = "cancelled", True
                elif row.status == "saving" and not active:
                    saving.append(row.id)
                elif (row.status == "running" and not active and
                        aware(row.updated_at) < datetime.now(timezone.utc) - timedelta(seconds=row.snapshot["timeout"] + 300)):
                    row.status, row.error = "uncertain", "图片生成结果尚未确认，请联系管理员核对，勿重复生成"
                continue
            if row.status == "running":
                if aware(row.updated_at) < datetime.now(timezone.utc) - timedelta(seconds=row.snapshot["timeout"] + 300):
                    row.status, row.error = "uncertain", "图片生成结果尚未确认，请联系管理员核对，勿重复生成"
            else:
                pending.append(row.id)
        db.commit()
    for identifier in pending:
        dispatch(identifier)
    for identifier in saving:
        save_outputs(identifier, factory)


def validate_references(db, access, references):
    """资源元数据刷新可能提交事务，须在整批预占前完成。"""
    for reference in references:
        from app.files.operations import file_revision
        resource, version = source(db, access, "image", reference.model_dump(mode="json"), require_revision=False)
        if not isinstance(resource, PrivateVersion):
            reference.revision = file_revision(resource)
        if version.size_bytes > 20 * 1024**2:
            raise HTTPException(413, "单张参考图不能超过 20 MiB")
        if version.content_type not in ("image/png", "image/jpeg", "image/webp"):
            raise HTTPException(422, "参考资源必须为 PNG、JPEG 或 WebP 图片")
    db.commit()


def create(db, access, payload, key, *, agent_tool_execution_id=None, confirmed_credits=None, target=None):
    request = payload.model_dump(mode="json", exclude={"model_id"} if payload.model_id is None else set())
    digest = hashlib.sha256(json.dumps(request, sort_keys=True).encode()).hexdigest()
    rows = admit(db, access, [(payload, confirmed_credits)], key, digest, agent_tool_execution_id, target=target)
    return read(rows[0])


def admit(db, access, items, key, digest, agent_tool_execution_id=None, *, studio=False, target=None):
    """按账号原子受理整批任务。工具由会话执行，手动提交由工作进程执行。"""
    from ..agent.tool_jobs import validate_owner
    access = access.revalidate(db)
    validate_owner(db, agent_tool_execution_id, access)
    lookup = select(ImageTask).where(ImageTask.account_id == access.user_id,
        ImageTask.actor_user_id == access.user_id,
        ImageTask.idempotency_key.like(f"studio:{key}:%") if studio else ImageTask.idempotency_key == key
    ).order_by(ImageTask.idempotency_key).execution_options(populate_existing=True)

    def replay(existing):
        if len(existing) != len(items) or any(row.content_hash != digest or
                row.workbench_work_id != (target.work_id if target else None) or
                row.workbench_version != (target.version if target else None) or
                row.agent_tool_execution_id != agent_tool_execution_id for row in existing):
            raise HTTPException(409, "此图片请求已提交，请勿更换内容重复提交")
        db.commit()
        if not studio and existing[0].status == "queued" and agent_tool_execution_id is None:
            dispatch(existing[0].id)
        return existing

    references = [ref for item, _ in items for ref in item.references]
    if references:
        existing = db.scalars(lookup).all()
        if existing:
            return replay(existing)
        validate_references(db, access, references)
        access = access.revalidate(db)
        validate_owner(db, agent_tool_execution_id, access)

    # 归档持有同一设置行的排他锁，直到图片任务持久化后才能检查在途候选。
    lock_model_admission(db)
    ensure_account(db, access.user_id)
    existing = db.scalars(lookup).all()
    if existing:
        return replay(existing)
    from app.files.quotas import lock_workspace
    lock_workspace(db, access.user_id)
    if target:
        versioned(db, access, "image", target, lock=True)
    for ref in references:
        if (ref.revision or "").startswith("wb:"):
            source(db, access, "image", ref.model_dump(mode="json"))
    rows = []
    try:
        for index, (item, credits) in enumerate(items):
            request = item.model_dump(mode="json", exclude_none=True)
            row = stage_task(db, access, item, f"studio:{key}:{index}" if studio else key,
                             request, digest, agent_tool_execution_id, credits)
            if target:
                row.workbench_work_id, row.workbench_version = target.work_id, target.version
            rows.append(row)
        db.commit()
    except Exception:
        db.rollback()
        raise
    if agent_tool_execution_id is None:
        for row in rows:
            dispatch(row.id)
    return rows


def stage_task(db, access, payload, key, request, digest, agent_tool_execution_id, confirmed_credits):
    """在已锁定模型和账号的事务中预占并登记，统一由调用方提交后派发。"""
    if agent_tool_execution_id is None and payload.model_id is not None:
        from .selection import require_user_model
        require_user_model(db, payload)
    size, quality, options = request_candidates(db, access.user_id, payload,
        agent_only=agent_tool_execution_id is not None)
    primary, _ = options[0]
    from app.files.quotas import check_capacity
    check_capacity(db, access.user_id, 1)
    from app.billing.workspace import multiplier, operation_snapshot, resolve_mapping_cost
    capability = CAPABILITIES[payload.operation]
    key_for_price = spec_key(size, quality)
    identifier = uuid4()
    billing = operation_snapshot(db, access.user_id, identifier, "image", capabilities=(capability,),
                                 model_id=primary.model_id, mapping_id=primary.mapping_id, spec_key=key_for_price)
    price = billing.context["prices"][capability]
    held = amount(exact_charge(payload.count, price) * multiplier(billing.context))
    if confirmed_credits is not None and held != confirmed_credits:
        raise HTTPException(409, "费用已变化，请重新确认")
    authorization_hold(db, access.user_id, access.user_id, identifier, held)
    transports = [{**transport_snapshot(quote, config), "cost": resolve_mapping_cost(
        db, quote.mapping_id, capability, spec_key=key_for_price)} for quote, config in options]
    snapshot = {"studio_model_name": db.get(CatalogModel, primary.model_id).name,
                "standard_model_id": str(primary.model_id), "model_version": primary.model_version,
                "requested_model_id": str(payload.model_id) if payload.model_id else None,
                "timeout": sum(item["timeout"] for item in transports), "candidates": transports,
                "billing_context": billing.context}
    row = ImageTask(id=identifier, account_id=access.user_id, actor_user_id=access.user_id,
         agent_tool_execution_id=agent_tool_execution_id,
         model_id=primary.mapping_id, session_hash=access.session_hash, idempotency_key=key, content_hash=digest,
         status="queued", payload={**request, "size": size, "quality": quality},
         snapshot=snapshot, encrypted_credentials="", held_credits=held,
        charged_credits=0, settled=False, cancel_requested=False, usage={}, outputs=[])
    db.add(row)
    from app.operations.audit_log import record_audit
    record_audit(db, owner_user_id=access.user_id, actor_user_id=access.user_id,
                 action="image.created", resource_type="image_task", resource_id=identifier)
    return row


def settle(db, row, count):
    if row.settled:
        return
    if "candidates" in row.snapshot:
        from app.billing.credits import settle_catalog_usage
        capability = CAPABILITIES[row.payload["operation"]]
        billing = db.scalar(select(BillingSnapshot).where(BillingSnapshot.account_id == row.account_id,
            BillingSnapshot.request_id == row.id, BillingSnapshot.event_key == "image").with_for_update())
        context = row.snapshot["billing_context"]
        actual = row.snapshot.get("used_cost") or {}
        context = {**context, "prices": {capability: {**context["prices"][capability],
            **{key: actual.get(key) for key in ("cost_credits_per_unit", "cost_unit", "cost_unit_size",
                "cost_multiplier", "mapping_id", "mapping_version", "connection_id", "connection_version")}}}}
        if billing is not None:
            billing.context = context
        event = settle_catalog_usage(db, row.account_id, row.actor_user_id, row.id,
            capability, count, billing if billing is not None else context, f"image:{row.id}:usage",
            metadata={"task_id": str(row.id)}, hold=row.held_credits)
        row.charged_credits, row.settled = event.credits, True
        return
    # 迁移前已排队的图片任务继续使用原冻结报价和既有账本约定。
    row.charged_credits = settle_legacy_images(
        db, account_id=row.account_id, actor_id=row.actor_user_id, task_id=row.id, model_id=row.model_id,
        operation=row.payload["operation"], count=count, snapshot=row.snapshot, held=row.held_credits)
    row.settled = True


def task_access(db, row):
    return Access(row.actor_user_id, row.session_hash).revalidate(db)


def run(identifier, factory=None, *, agent_tool_execution_id=None, check_active=None, on_progress=None):
    from .adapters import generate, validate_image, ImageRejected, ImageUncertain
    from app.model_catalog.providers import frozen_image_key, image_transport_key
    from app.files.cache import read_bytes
    factory = factory or SessionLocal
    identifier = UUID(str(identifier))
    with factory() as db:
        row = db.get(ImageTask, identifier, with_for_update=True, populate_existing=True)
        if row and row.status == "saving":
            db.commit()
            save_outputs(identifier, factory)
            return
        if not row or row.status != "queued":
            return
        if row.agent_tool_execution_id != agent_tool_execution_id:
            return
        preparation_stage = "authorization"
        try:
            if row.agent_tool_execution_id:
                from ..agent.tool_jobs import owner_active
                if not owner_active(db, row.agent_tool_execution_id):
                    row.cancel_requested = True
            if check_active:
                try:
                    check_active()
                except Exception:
                    row.cancel_requested = True
            access = task_access(db, row)
            if row.cancel_requested:
                settle(db, row, 0)
                row.status = "cancelled"
                db.commit()
                return
            preparation_stage = "references"
            references = []
            for reference in row.payload["references"]:
                resource, version = source(db, access, "image", reference)
                raw = read_bytes(db, access, resource, version, revision=reference["revision"])
                references.append(validate_image(raw))
            # read_bytes 会提交事务，因此提交上游请求前需要重新加锁领取任务。
            row = db.get(ImageTask, identifier, with_for_update=True, populate_existing=True)
            if row.status != "queued":
                return
            if row.cancel_requested:
                settle(db, row, 0)
                row.status = "cancelled"
                db.commit()
                return
            # 在进入可能计费的提交阶段前先解密本地凭据。
            preparation_stage = "credentials"
            transports = row.snapshot.get("candidates")
            if transports is None:
                if not current_connection(db, row.snapshot, row.model_id, strict=False):
                    raise HTTPException(409, "图片模型已停用")
                secret = frozen_image_key(row)
            else:
                secret = None
            preparation_stage = "authorization"
            access = task_access(db, row)
            if row.agent_tool_execution_id and not owner_active(db, row.agent_tool_execution_id):
                row.cancel_requested = True
            if check_active:
                try:
                    check_active()
                except Exception:
                    row.cancel_requested = True
            if row.cancel_requested:
                settle(db, row, 0)
                row.status = "cancelled"
                db.commit()
                notify(row, on_progress)
                return
            row.status = "running"
            db.commit()
            notify(row, on_progress)
        except Exception as exc:
            logger.warning("Image task preparation failed: task=%s stage=%s error_type=%s", identifier, preparation_stage, type(exc).__name__)
            db.rollback()
            row = db.get(ImageTask, identifier, with_for_update=True)
            if row.status == "queued":
                settle(db, row, 0)
                if isinstance(exc, HTTPException) and isinstance(exc.detail, str):
                    message = exc.detail
                else:
                    message = {"authorization": "图片任务启动失败，请联系管理员并提供任务编号",
                        "references": "参考图片读取失败，请确认图片可用后重新选择",
                        "credentials": "图片服务凭据无法读取，请联系管理员检查服务加密配置"}[preparation_stage]
                row.status, row.error = "failed", message
                db.commit()
            return
        try:
            if transports is None:
                images, request_id, usage = generate(row.snapshot, secret, row.payload, references)
            else:
                payload, model_id = row.payload, row.snapshot["standard_model_id"]

                def invoke(transport):
                    # 每次切线前重新检查线路版本、任务会话权限与取消状态。
                    with factory() as guard:
                        current = guard.get(ImageTask, identifier, with_for_update=True)
                        if not current or current.status != "running" or current.cancel_requested:
                            raise ImageRejected("已停止生成图片")
                        if current.agent_tool_execution_id and not owner_active(guard, current.agent_tool_execution_id):
                            raise ImageRejected("已停止生成图片")
                        try:
                            task_access(guard, current)
                            if check_active:
                                check_active()
                        except Exception as exc:
                            raise ImageRejected("图片请求已失效，请重新发起") from exc
                        mapping_id = UUID(transport["mapping_id"])
                        connection = current_connection(guard, transport, mapping_id, model_id=model_id)
                        if not connection:
                            raise ImageRejected("图片服务暂不可用，请稍后重试", retry_safe=True)
                        try:
                            token = image_transport_key(connection)
                        except Exception as exc:
                            raise ImageRejected("图片服务暂不可用，请稍后重试", retry_safe=True) from exc
                        # 先持久化实际尝试的线路，以便未知结果也可核对；不记录密钥。
                        current.model_id = mapping_id
                        current.snapshot = {**current.snapshot, "used_mapping_id": str(mapping_id),
                                            "used_cost": transport["cost"]}
                        guard.commit()
                    return generate(transport, token, payload, references)

                images, request_id, usage = execute_with_fallback(transports, invoke)
            # 结算和取消都先锁定任务，再锁定账户。
            row = db.get(ImageTask, identifier, with_for_update=True, populate_existing=True)
            if not row or row.settled or row.status not in ("running", "uncertain"):
                return
            row.upstream_request_id, row.usage = request_id or None, usage
            # 先持久化已校验图片，再尝试交付到对象存储。
            # 私有加密暂存会在资源提交时移除。
            row.outputs = [{"encrypted_data": _seal_output(raw),
                            "mime": mime, "size": len(raw)} for raw, mime in images]
            row.status = "saving"
            settle(db, row, len(images))
            db.commit()
            notify(row, on_progress)
        except ImageRejected as exc:
            db.rollback()
            row = db.get(ImageTask, identifier, with_for_update=True, populate_existing=True)
            if not row or row.settled or row.status not in ("running", "uncertain"):
                return
            settle(db, row, 0)
            row.status, row.error = ("cancelled", None) if row.cancel_requested else ("failed", str(exc))
            db.commit()
            return
        except Exception as exc:
            db.rollback()
            row = db.get(ImageTask, identifier, with_for_update=True, populate_existing=True)
            # 结算可能已提交。保留加密暂存供恢复任务交付，不覆盖已核对的终态。
            if not row or row.settled or row.status not in ("running", "uncertain"):
                return
            logger.warning("Image task result uncertain: task=%s error_type=%s", identifier, type(exc).__name__)
            if isinstance(exc, ImageUncertain) and exc.request_id:
                row.upstream_request_id = exc.request_id
            row.status, row.error = "uncertain", "图片生成结果尚未确认，请联系管理员核对，勿重复生成"
            db.commit()
            return
    save_outputs(identifier, factory)
    with factory() as db:
        notify(db.get(ImageTask, identifier), on_progress)


def save_outputs(identifier, factory=None):
    from app.files.operations import workspace_lock
    factory = factory or SessionLocal
    with factory() as db:
        row = db.get(ImageTask, identifier)
        if row is None:
            return
        with workspace_lock(db, row.account_id):
            return _save_outputs(identifier, factory)


def _seal_output(raw):
    """保留历史暂存格式，让旧任务和新任务可用同一交付路径恢复。"""
    from app.integrations import mcp_client
    try:
        return mcp_client.encrypt_headers({"api_key": base64.b64encode(raw).decode()})
    except mcp_client.MCPError as exc:
        raise HTTPException(503, "尚未配置服务端凭据加密密钥") from exc


def _open_output(value):
    from app.integrations import mcp_client
    return base64.b64decode(mcp_client.decrypt_headers(value).get("api_key", ""), validate=True)


def _save_outputs(identifier, factory):
    from app.files.assets import output as save_candidate
    from io import BytesIO
    from app.infra.storage import delete_object
    factory = factory or SessionLocal
    with factory() as db:
        row = db.get(ImageTask, identifier, with_for_update=True, populate_existing=True)
        if not row or row.status not in ("saving", "save_failed") or not row.settled:
            return
        uploaded = []
        try:
            access = task_access(db, row)
            outputs = []
            for index, output in enumerate(row.outputs):
                if output.get("resource"):
                    outputs.append(output)
                    continue
                data = _open_output(output["encrypted_data"])
                suffix = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}[output["mime"]]
                resource = save_candidate(db, access, row, "image", f"images/{row.id}/{index+1}.{suffix}", BytesIO(data),
                                   len(data), hashlib.sha256(data).hexdigest(), output["mime"], uploaded=uploaded)
                outputs.append({"mime": output["mime"], "size": output["size"], "resource": resource})
            row.outputs = outputs
            row.status = "cancelled" if row.cancel_requested else "failed" if not outputs else "completed" if len(outputs) == row.payload["count"] else "partial"
            row.error = "未返回可保存的图片，未扣除生成积分" if not outputs else None
            db.commit()
        except Exception as exc:
            db.rollback()
            # 回执丢失时文件可能已被正式引用，只有确认交付未完成才允许补偿。
            row = db.get(ImageTask, identifier, with_for_update=True, populate_existing=True)
            if not row or row.status not in ("saving", "save_failed"):
                return
            logger.warning("Image delivery failed: task=%s error_type=%s", identifier, type(exc).__name__)
            for key in uploaded:
                try:
                    delete_object(key)
                except Exception:
                    pass
            row.status, row.error = "save_failed", "图片已生成但尚未保存，请恢复权限或空间后重试保存，无需再次生成"
            db.commit()
            return
