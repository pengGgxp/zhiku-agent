"""聊天、工作台与文件目录共用的私有分片上传。"""
import hashlib
import mimetypes
from datetime import timedelta
from pathlib import PurePosixPath
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from app.conversations import attachments
from app.files.business import PRIVATE_UPLOADS
from app.files import mutations, operations as ops, quotas, shared, workspace
from app.identity.auth import aware, get_access, now
from app.infra.db import get_db
from app.models import ChatAttachment, WorkspaceFile
from app.storage_models import FileUpload

router = APIRouter(prefix="/file-uploads", tags=["file-uploads"])


class UploadInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: UUID
    source: Literal["chat_upload", "resource_upload", *PRIVATE_UPLOADS]
    filename: str = Field(min_length=1, max_length=255)
    size_bytes: int = Field(gt=0, strict=True)
    directory: str = ""
    conflict: Literal["error", "keep_both", "replace"] = "error"
    revision: str | None = None


def part_size(row):
    return max(8 * quotas.MIB, (row.size_bytes + 9999) // 10000)


def expected(row, number):
    chunk = part_size(row)
    if number < 1 or (number - 1) * chunk >= row.size_bytes:
        raise HTTPException(422, "分片编号无效")
    return min(chunk, row.size_bytes - (number - 1) * chunk)


def owned(db, access, identifier):
    row = db.get(FileUpload, identifier, populate_existing=True, with_for_update=True)
    if not row or row.account_id != access.user_id:
        raise HTTPException(404, "上传任务不存在")
    if aware(row.expires_at) <= now() or row.state == "cancelled":
        raise HTTPException(410, "上传已失效，请重新选择文件")
    return row


def reserve(db, access, row, *, keep_both=False):
    limit = quotas.settings(db).upload_limit_bytes
    if row.size_bytes > limit:
        raise HTTPException(413, f"单个文件不能超过 {limit // quotas.MIB} MiB")
    if row.source in PRIVATE_UPLOADS:
        _, maximum, error = PRIVATE_UPLOADS[row.source]
        if row.size_bytes > maximum:
            raise HTTPException(413, error)
        quotas.check_capacity(db, access.user_id, row.size_bytes, exclude_key=row.object_key)
        row.reserved_bytes, row.state = row.size_bytes, "uploading"
        return row.object_key
    files, dirs, _ = mutations.snapshot(db, access)
    parent = str(PurePosixPath(row.path).parent)
    if row.source == "resource_upload" and parent != "." and parent not in dirs:
        raise HTTPException(404, "目标文件夹不存在，请重新选择")
    if keep_both and (row.path in files or row.path in dirs):
        row.path = mutations.unique_name(row.path, set(files) | dirs)
    mutations.validate_destination(row.path, files, dirs)
    if row.path in dirs:
        raise HTTPException(409, "该名称已用于文件夹，请更换文件名")
    current = files.get(row.path)
    revision = ops.file_revision(current) if current else None
    if revision != row.revision:
        raise HTTPException(409, {"message": "文件已变化或存在同名文件，请重新选择",
            "conflicts": [{"path": row.path, "revision": revision, "kind": "file"}]})
    amount = max(0, row.size_bytes - (current.size_bytes if current else 0))
    quotas.check_capacity(db, access.user_id, amount, exclude_key=row.object_key)
    row.reserved_bytes, row.state = amount, "uploading"
    return workspace.current_storage_key(db, current) if current else shared.object_key(access.user_id, row.path)


def uploaded(store, row):
    parts = sorted(store.parts(row.object_key, row.multipart_id), key=lambda item: int(item["PartNumber"]))
    return [part for part in parts if int(part["Size"]) == expected(row, int(part["PartNumber"]))]


def pause(db, row):
    db.rollback()
    db.refresh(row, with_for_update=True)
    if row.state == "uploading":
        row.state, row.reserved_bytes = "paused", 0
        db.commit()


@router.post("")
def start(payload: UploadInput, db=Depends(get_db), access=Depends(get_access)):
    name = workspace.valid_path(payload.filename)
    if "/" in name:
        raise HTTPException(422, "请选择单个文件名")
    if payload.source == "chat_upload":
        if PurePosixPath(name).suffix.lower() not in attachments.ATTACHMENT_SUFFIXES:
            raise HTTPException(415, "该格式暂不能作为对话附件")
        path = f"uploads/{payload.request_id}/{name}"
    else:
        path = f"{payload.directory}/{name}" if payload.directory else name
    signature = ops.fingerprint(payload.model_dump(mode="json"))
    with ops.workspace_lock(db, access.user_id):
        row = db.get(FileUpload, payload.request_id, populate_existing=True)
        parts, sealed = [], False
        if row:
            row = owned(db, access, payload.request_id)
            if row.signature != signature:
                raise HTTPException(409, "上传内容已变化，请重新选择文件")
            if row.state not in {"completed", "sealed"}:
                try:
                    reserve(db, access, row)
                    store = ops.storage(db)
                    sealed = bool(store.head(row.object_key))
                    if not sealed:
                        parts = [int(part["PartNumber"]) for part in uploaded(store, row)]
                except Exception:
                    pause(db, row)
                    raise
        else:
            row = FileUpload(id=payload.request_id, account_id=access.user_id, signature=signature,
                path=path, source=payload.source, size_bytes=payload.size_bytes,
                revision=payload.revision if payload.conflict == "replace" and payload.source == "resource_upload" else None,
                object_key=f"accounts/{access.user_id}/file-uploads/{uuid4()}",
                expires_at=now() + timedelta(hours=24))
            if payload.source in PRIVATE_UPLOADS:
                domain, _, _ = PRIVATE_UPLOADS[payload.source]
                row.object_key = f"accounts/{access.user_id}/business/{domain}/{uuid4()}"
            reserve(db, access, row, keep_both=payload.conflict == "keep_both")
            store = ops.storage(db)
            key = row.object_key
            upload_id = store.begin(key, mimetypes.guess_type(name)[0] or "application/octet-stream")
            row.multipart_id = upload_id
            db.add(row)
            try:
                db.flush()
            except Exception:
                db.rollback()
                store.abort(key, upload_id)
                raise
        response = {"id": str(row.id), "part_size": part_size(row), "parts": parts,
                    "sealed": sealed, "result": row.result}
        db.commit()
        return response


@router.post("/{identifier}/parts/{number}")
def sign(identifier: UUID, number: int, db=Depends(get_db), access=Depends(get_access)):
    row = owned(db, access, identifier)
    if row.state != "uploading":
        raise HTTPException(409, "请重新开始上传")
    size = expected(row, number)
    try:
        return {"url": ops.storage(db).part_url(row.object_key, row.multipart_id, number, size)}
    except Exception:
        pause(db, row)
        raise


def publish(db, access, row):
    target = reserve(db, access, row)
    store = ops.storage(db)
    head = store.head(row.object_key)
    if not head:
        parts = uploaded(store, row)
        count = (row.size_bytes + part_size(row) - 1) // part_size(row)
        if [int(part["PartNumber"]) for part in parts] != list(range(1, count + 1)):
            raise HTTPException(409, "分片尚未传完，请重试")
        store.complete(row.object_key, row.multipart_id, parts)
        head = store.head(row.object_key)
    if not head or int(head["Content-Length"]) != row.size_bytes:
        raise HTTPException(409, "文件大小已变化，请重新选择文件")
    name = PurePosixPath(row.path).name
    if row.source in PRIVATE_UPLOADS:
        # 任务接管前保留预占，未提交的素材由过期上传清理。
        row.state, row.result = "sealed", {"upload_id": str(row.id)}
        if row.source.endswith("_asset"):
            from app.files.assets import sealed
            row.result = sealed(row, PRIVATE_UPLOADS[row.source][0]).view()
            row.revision = head.get("ETag")
        db.commit()
        return row.result
    kind = mimetypes.guess_type(name)[0] or "application/octet-stream"
    digest = ""
    if row.source == "chat_upload":
        metadata = attachments.reference_metadata(name, row.size_bytes)
        if metadata is None:
            with store.download(row.object_key) as stream:
                data = stream.read(row.size_bytes + 1)
            if len(data) != row.size_bytes:
                raise HTTPException(409, "文件不完整，请重新上传")
            metadata = attachments.attachment_metadata(data, name)
            digest = hashlib.sha256(data).hexdigest()
        kind = metadata["content_type"]

    def update():
        live = store.head(target)
        if not live or int(live["Content-Length"]) != row.size_bytes or (
                head.get("CRC64") is not None and live.get("CRC64") != head["CRC64"]):
            raise HTTPException(409, "文件校验失败，请重试")
        item = shared.index_file(db, access, row.path, size=row.size_bytes, content_type=kind,
            digest=digest, source=row.source, key=target)
        resource = db.get(WorkspaceFile, UUID(item["id"]))
        resource.live_etag = live["ETag"]
        db.flush()
        result = workspace.read_file(resource)
        if row.source == "chat_upload":
            attachment = ChatAttachment(account_id=access.user_id, user_id=access.user_id,
                filename=name, size_bytes=row.size_bytes, object_key=target, content_hash=digest,
                source=row.source, resource_path=row.path, resource_file_id=resource.id,
                resource_version=1, **metadata)
            db.add(attachment)
            db.flush()
            result = attachments.attachment_read(attachment)
        row.state, row.reserved_bytes, row.result = "completed", 0, result
        return result

    return ops.execute(db, access, [{"key": target, "source": row.object_key, "direct_upload": True,
        "source_revision": ops.revision(head), "expected": row.revision}], update)


@router.get("/{identifier}")
def receipt(identifier: UUID, db=Depends(get_db), access=Depends(get_access)):
    """等待正在发布的写入结束后只读核对回执，不重新预占。"""
    with ops.workspace_lock(db, access.user_id):
        row = owned(db, access, identifier)
        return {"state": row.state, "result": row.result}


@router.post("/{identifier}/complete")
def complete(identifier: UUID, db=Depends(get_db), access=Depends(get_access)):
    with ops.workspace_lock(db, access.user_id):
        row = owned(db, access, identifier)
        if row.state in {"completed", "sealed"}:
            return row.result
        if row.state != "uploading":
            raise HTTPException(409, "请重新开始上传")
        try:
            result = publish(db, access, row)
        except Exception:
            pause(db, row)
            raise
        if row.state != "sealed":
            cleanup(db, row)
        return result


def cleanup(db, row):
    try:
        store = ops.storage(db)
        if row.state != "completed" and not store.head(row.object_key):
            store.abort(row.object_key, row.multipart_id)
        else:
            store.delete(row.object_key)
        row.multipart_id = ""
        db.commit()
    except Exception:
        # 保留清理标记，交给定时任务重试。
        db.rollback()


@router.delete("/{identifier}", status_code=204)
def stop(identifier: UUID, resumable: bool = False, db=Depends(get_db), access=Depends(get_access)):
    with ops.workspace_lock(db, access.user_id):
        row = owned(db, access, identifier)
        if row.state == "completed":
            return
        if row.state == "sealed":
            resumable = False
        row.reserved_bytes, row.state = 0, "paused" if resumable else "cancelled"
        db.commit()
        if not resumable:
            cleanup(db, row)


def from_stream(file, payload, db, access):
    """已有表单接口按分片转交同一套校验与发布流程。"""
    session = start(payload, db, access)
    if session["result"]:
        return session["result"]
    row = owned(db, access, payload.request_id)
    try:
        if not session["sealed"]:
            store = ops.storage(db)
            for number, offset in enumerate(range(0, row.size_bytes, part_size(row)), 1):
                file.file.seek(offset)
                store.upload_part(row.object_key, row.multipart_id, number, file.file.read(expected(row, number)))
        db.commit()
        return complete(payload.request_id, db, access)
    except Exception:
        pause(db, row)
        raise


def cleanup_uploads(db):
    candidates = db.execute(select(FileUpload.id, FileUpload.account_id).where(
        (FileUpload.expires_at <= now()) |
        (FileUpload.state.in_(("completed", "cancelled")) & (FileUpload.multipart_id != "")))).all()
    for identifier, account in candidates:
        with ops.workspace_lock(db, account):
            row = db.get(FileUpload, identifier, populate_existing=True)
            if row and row.multipart_id:
                cleanup(db, row)
            if row and not row.multipart_id and aware(row.expires_at) <= now():
                db.delete(row)
                db.commit()
