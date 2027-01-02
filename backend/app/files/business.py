"""业务文件只提供账号与业务域内的不可变对象，复用决策由业务负责。"""
import hashlib
import io
import re
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.files.downloads import download_response
from app.files.quotas import check_capacity, lock_workspace
from app.infra import storage
from app.models import AccountCleanupObject, BusinessFile, WorkspaceFile


# 私有直传入口只接受已注册用途；限制沿用各域原有规则。
PRIVATE_UPLOADS = {
    "image_asset": ("image", 20 * 1024**2, "图片过大"),
    "video_asset": ("video", 2 * 1024**3, "视频过大"),
    "audio_transcription": ("audio", 2 * 1024**3, "录音不能超过 2 GB")}


def get(db, uid, domain, key):
    row = db.scalar(select(BusinessFile).where(
        BusinessFile.object_key == key, BusinessFile.account_id == uid, BusinessFile.domain == domain))
    if not row:
        raise HTTPException(404, "业务文件不存在")
    return row


def put(db, uid, domain, data, mime):
    """新建独立副本，与业务记录一起提交；失败时由调用方回滚事务。"""
    return put_stream(db, uid, domain, io.BytesIO(data), len(data), mime, hashlib.sha256(data).hexdigest())


def put_stream(db, uid, domain, stream, size, mime, digest):
    """以可定位的流暂存私有素材或候选，配额按实际大小计。"""
    if not re.fullmatch(r"[a-z][a-z0-9_]{0,47}", domain) or size <= 0 or not mime or len(mime) > 255:
        raise HTTPException(422, "业务文件参数无效")
    lock_workspace(db, uid)
    check_capacity(db, uid, size)
    key = f"accounts/{uid}/business/{domain}/{uuid4()}"
    row = BusinessFile(account_id=uid, domain=domain, object_key=key, size_bytes=size,
                       content_type=mime, content_hash=digest)
    _journal(db, key)
    storage.upload_fileobj(stream, key, mime)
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


def capture(db, uid, domain, store, source, size, mime, *, upload=None, etag=None):
    """接管已封存的私有直传，或按资源版本在桶内复制，避免读取完整文件。"""
    lock_workspace(db, uid)
    if upload and (upload.account_id != uid or upload.state != "sealed" or upload.object_key != source
                   or upload.size_bytes != size or not source.startswith(f"accounts/{uid}/business/{domain}/")):
        raise HTTPException(409, "直传文件尚未封存或不可用")
    check_capacity(db, uid, size, exclude_key=source if upload else None)
    if not re.fullmatch(r"[a-z][a-z0-9_]{0,47}", domain) or size <= 0:
        raise HTTPException(422, "业务文件参数无效")
    head = store.head(source)
    if (not head or head["Content-Length"] != size or not head.get("ETag")
            or str(head.get("Type")).lower() == "symlink" or etag and head["ETag"] != etag):
        raise HTTPException(409, "来源文件已变化，请重新选择")
    if upload:
        key = source
        upload.state, upload.multipart_id, upload.reserved_bytes = "completed", "", 0
    else:
        key = f"accounts/{uid}/business/{domain}/{uuid4()}"
        _journal(db, key)
        from app.files.operations import copy_object
        copy_object(store, source, key, etag=head["ETag"], create=True)
        live = store.head(key)
        if not live or live["Content-Length"] != size or live.get("CRC64") != head.get("CRC64"):
            raise HTTPException(409, "文件副本校验失败")
    row = BusinessFile(account_id=uid, domain=domain, object_key=key, size_bytes=size,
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


def resource_version(db, access, reference, *, require_revision=True):
    """按账号解析固定版本；旧请求仍可由领域显式允许省略修订号。"""
    from app.files.operations import file_revision
    from app.files.workspace import resolve_input
    resource, version = resolve_input(db, access, reference, check_only=True)
    revision = reference.get("revision")
    if (reference.get("version") != version.version or
            (require_revision or revision is not None) and revision != file_revision(resource)):
        raise HTTPException(409, "素材已更新，请重新选择")
    return resource, version


def deliver(db, access, path, stream, size, digest, mime, *, uploaded):
    """将结果写入既有资源目录和账本，返回原有资源链接。"""
    from app.files import shared
    from app.files.integrity import object_fingerprint
    from app.files.workspace import _stage_stream, read_file, valid_path

    # 进程在上传后中断时，仅接回同账号同任务路径、内容完全一致的对象。
    store = shared.backend(db)
    key = shared.object_key(access.user_id, valid_path(path))
    metadata = store.head(key) if store is not None else None
    if metadata is not None:
        if (str(metadata.get("Type")).lower() == "symlink" or metadata.get("Content-Length") != size
                or object_fingerprint(store, key) != (size, digest) or store.head(key) != metadata):
            raise HTTPException(409, "另存目标已变化")
        check_capacity(db, access.user_id, size, exclude_key=key)
        item = shared.index_file(db, access, path, size=size, content_type=mime, digest=digest)
        resource = db.get(WorkspaceFile, UUID(item["id"]))
        resource.live_etag = metadata.get("ETag")
        db.flush()
        return read_file(resource)
    return read_file(_stage_stream(access.user_id, access, db, path, stream, size, digest, mime,
                                   uploaded=uploaded))


def spool(chunks, *, limit, verify=None):
    """把有上限的内容流落到临时文件；调用方必须关闭文件。"""
    from tempfile import TemporaryFile
    stream = TemporaryFile()
    digest = hashlib.sha256()
    size = 0
    try:
        for block in chunks:
            size += len(block)
            if size > limit:
                raise HTTPException(413, "文件过大")
            digest.update(block)
            stream.write(block)
        stream.seek(0)
        if verify:
            verify(stream, size)
        stream.seek(0)
        return stream, size, digest.hexdigest()
    except BaseException:
        stream.close()
        raise
