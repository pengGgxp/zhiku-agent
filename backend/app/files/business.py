"""业务文件只提供账号与业务域内的不可变对象，复用决策由业务负责。"""
import hashlib
import io
import re
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.files.downloads import download_response
from app.files.quotas import check_capacity, lock_workspace
from app.infra import storage
from app.models import AccountCleanupObject, BusinessFile


def get(db, uid, domain, key):
    row = db.scalar(select(BusinessFile).where(
        BusinessFile.object_key == key, BusinessFile.account_id == uid, BusinessFile.domain == domain))
    if not row:
        raise HTTPException(404, "业务文件不存在")
    return row


def put(db, uid, domain, data, mime):
    """新建独立副本，与业务记录一起提交；失败时由调用方回滚事务。"""
    if not re.fullmatch(r"[a-z][a-z0-9_]{0,47}", domain) or not data or not mime or len(mime) > 255:
        raise HTTPException(422, "业务文件参数无效")
    lock_workspace(db, uid)
    check_capacity(db, uid, len(data))
    key = f"accounts/{uid}/business/{domain}/{uuid4()}"
    row = BusinessFile(account_id=uid, domain=domain, object_key=key, size_bytes=len(data),
                       content_type=mime, content_hash=hashlib.sha256(data).hexdigest())
    _journal(db, key)
    storage.upload_fileobj(io.BytesIO(data), key, mime)
    db.add(row)
    db.flush()
    return row


def _journal(db, key):
    if db.get_bind().dialect.name == "postgresql":
        # 上传前独立登记补偿，持锁期间清理器跳过；业务事务回滚或进程中断后自动可清理。
        with Session(db.get_bind()) as journal:
            journal.add(AccountCleanupObject(object_key=key))
            journal.commit()
        pending = db.get(AccountCleanupObject, key, with_for_update=True)
        if pending is None:
            raise HTTPException(409, "文件写入已失效，请重试")
        db.delete(pending)


def capture_audio(db, uid, store, source, size, mime, *, upload=None, etag=None):
    """接管已封存的私有直传，或按资源版本在桶内复制，避免读取整段录音。"""
    lock_workspace(db, uid)
    check_capacity(db, uid, size, exclude_key=source if upload else None)
    head = store.head(source)
    if (not head or head["Content-Length"] != size or not head.get("ETag")
            or str(head.get("Type")).lower() == "symlink" or etag and head["ETag"] != etag):
        raise HTTPException(409, "原录音已变化，请重新选择")
    if upload:
        key = source
        upload.state, upload.multipart_id, upload.reserved_bytes = "completed", "", 0
    else:
        key = f"accounts/{uid}/business/audio/{uuid4()}"
        _journal(db, key)
        store.copy(source, key, etag=head["ETag"], create=True)
        live = store.head(key)
        if not live or live["Content-Length"] != size or live.get("CRC64") != head.get("CRC64"):
            raise HTTPException(409, "录音副本校验失败")
    row = BusinessFile(account_id=uid, domain="audio", object_key=key, size_bytes=size,
                       content_type=mime, content_hash="")
    db.add(row)
    db.flush()
    return row


def read(db, uid, domain, key, *, limit):
    row = get(db, uid, domain, key)
    if row.size_bytes > limit:
        raise HTTPException(413, "业务文件过大")
    with storage.download_fileobj(key) as stream:
        data = stream.read(row.size_bytes + 1)
    if len(data) != row.size_bytes or hashlib.sha256(data).hexdigest() != row.content_hash:
        raise HTTPException(409, "业务文件校验失败")
    return data


def download(db, access, request, domain, key, *, filename, resource, inline):
    row = get(db, access.user_id, domain, key)
    return download_response(db, access, request, object_key=key, size=row.size_bytes,
                             content_type=row.content_type, filename=filename, resource=resource, inline=inline)


def release(db, uid, domain, keys):
    """调用方先解除业务引用，文件删除和清理队列在同一事务生效。"""
    lock_workspace(db, uid)
    for key in set(keys):
        db.delete(get(db, uid, domain, key))
        db.add(AccountCleanupObject(object_key=key))


def cleanup(db, keys):
    """提交后尝试立即回收，失败时保留队列供后台重试。"""
    for key in sorted(set(keys)):
        pending = db.get(AccountCleanupObject, key, with_for_update=True)
        if pending:
            try:
                storage.delete_object(key)
            except Exception:
                continue
            db.delete(pending)
    db.commit()
