"""每轮只推进一个阶段，重派不能再次创建上游视频。"""
import logging
from datetime import timedelta
from uuid import UUID

import httpx
from fastapi import HTTPException
from sqlalchemy import select

from app.files.cache import read_bytes, read_stream
from app.files.operations import workspace_lock
from app.files.assets import output
from app.identity.auth import Access, aware, now
from app.infra.db import SessionLocal
from app.infra.storage import delete_object
from app.model_catalog import providers
from app.models import ModelConnection, SiteModelProvider, VideoTask
from . import openai
from .service import ACTIVE, settle, source_file

logger = logging.getLogger(__name__)


def dispatch(identifier, delay=0):
    from app.tasks import process_video_task
    try:
        process_video_task.apply_async(args=[str(identifier)], countdown=delay)
    except Exception:
        logger.warning("视频任务等待重新派发：%s", identifier)


def recover(factory=SessionLocal):
    with factory() as db:
        for identifier in db.scalars(select(VideoTask.id).where(VideoTask.status.in_(ACTIVE))):
            dispatch(identifier)


def client_for(db, row):
    snapshot = row.snapshot
    connection = db.get(ModelConnection, UUID(snapshot["connection_id"]))
    mapping = db.get(SiteModelProvider, row.mapping_id)
    if (not connection or not connection.enabled or connection.base_url != snapshot["base_url"]
            or not mapping or not mapping.enabled or not mapping.published or mapping.connection_id != connection.id
            or (row.status == "queued" and mapping.version != snapshot["mapping_version"])):
        raise HTTPException(409, "视频线路已变更或停用，请检查模型设置")
    secret = providers._decrypt_api_key(connection.encrypted_api_key)
    return httpx.Client(base_url=connection.base_url.rstrip("/") + "/", timeout=connection.timeout_seconds,
                        headers={"Authorization": f"Bearer {secret}"}, follow_redirects=False, trust_env=False)


def submit(db, row):
    access = Access(row.account_id, row.session_hash).revalidate(db)
    source = None
    if pair := source_file(db, access, row.payload):
        resource, version = pair
        ref = row.payload.get("video") or row.payload.get("first_frame") or row.payload["reference_image"]
        if row.payload.get("video"):
            body = read_stream(db, access, resource, version, revision=ref["revision"])
        else:
            body = read_bytes(db, access, resource, version, revision=ref["revision"])
        source = (body, version.content_type)
    try:
        return send(db, row, access, source)
    finally:
        if source and hasattr(source[0], "close"):
            source[0].close()


def send(db, row, access, source):
    # 读取素材可能提交事务；重新领取并持久化提交边界，再发送唯一一次 POST。
    row = db.get(VideoTask, row.id, populate_existing=True, with_for_update=True)
    if row.status != "queued":
        return
    access.revalidate(db)
    with client_for(db, row) as client:
        row.status = "submitting"
        db.commit()
        remote = openai.submit(client, row.snapshot["model"], row.payload, source,
                               row.snapshot.get("adapter") or row.snapshot.get("protocol", "openai_videos"))
    row = db.get(VideoTask, row.id, populate_existing=True, with_for_update=True)
    row.upstream_request_id, row.status, row.error = remote, "running", None
    db.commit()
    dispatch(row.id, 5)


def save(db, row, client, uploaded):
    stream, size, digest = openai.content(client, row.upstream_request_id)
    with stream:
        access = Access(row.account_id, row.session_hash).revalidate(db)
        with workspace_lock(db, row.account_id):
            row.resource = output(db, access, row, "video", f"videos/{row.id}.mp4", stream, size, digest,
                                            "video/mp4", uploaded=uploaded)
            settle(db, row, "completed")
            db.commit()


def run(identifier, factory=SessionLocal):
    identifier = UUID(str(identifier))
    uploaded = []
    with factory() as db:
        row = db.get(VideoTask, identifier, with_for_update=True)
        if not row or row.status not in ACTIVE:
            return
        stage = row.status
        try:
            if stage == "queued":
                return submit(db, row)
            if stage == "submitting":
                if aware(row.updated_at) < now() - timedelta(minutes=15):
                    row.status, row.error = "uncertain", "提交结果待核对，请联系管理员，勿重复生成"
                    db.commit()
                else:
                    dispatch(identifier, 60)
                return
            with client_for(db, row) as client:
                if stage == "saving":
                    return save(db, row, client, uploaded)
                status = openai.poll(client, row.upstream_request_id)
                if status == "failed":
                    settle(db, row, "failed", "上游生成失败，已释放预占积分")
                elif status == "completed":
                    row.status, row.error = "saving", None
                else:
                    row.updated_at, row.error = now(), "上游排队中" if status == "queued" else None
                db.commit()
                if row.status in ACTIVE:
                    dispatch(identifier, 0 if status == "completed" else 8)
        except Exception as exc:
            db.rollback()
            logger.warning("视频任务 %s 阶段 %s 异常：%s", identifier, stage, type(exc).__name__)
            row = db.get(VideoTask, identifier, populate_existing=True, with_for_update=True)
            if row.status != stage and not (stage == "queued" and row.status == "submitting"):
                return
            if row.status == "queued" or isinstance(exc, openai.Rejected):
                message = str(exc) if isinstance(exc, openai.Rejected) else (
                    exc.detail if isinstance(exc, HTTPException) and isinstance(exc.detail, str) else "无法读取素材或连接视频服务")
                settle(db, row, "failed", message)
            elif row.status == "submitting":
                row.status, row.error = "uncertain", "提交结果待核对，请联系管理员，勿重复生成"
            elif row.status == "running":
                row.status, row.error = "paused", "查询中断，可以继续查询，无需重新生成"
            else:
                for key in uploaded:
                    try:
                        delete_object(key)
                    except Exception:
                        logger.warning("视频临时文件清理失败：%s", identifier)
                row.status, row.error = "save_failed", "视频已生成，请检查存储空间后重试保存"
            db.commit()
