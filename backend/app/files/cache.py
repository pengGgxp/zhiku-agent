"""Bounded, cross-process cache outside isolated execution containers."""
import hashlib
import logging
import os
import shutil
from pathlib import Path
import tempfile
import time

from filelock import FileLock
from fastapi import HTTPException

from app.infra.config import get_settings
from app.files import quotas as billing
from app.infra.storage import download_range_fileobj

logger = logging.getLogger("app.resource_cache")


def purge_account_cache(user_ids):
    root = Path(get_settings().resource_cache_dir)
    if not root.is_dir():
        return
    with FileLock(str(root / "eviction.lock"), timeout=120):
        # Legacy cache names are content-derived hashes with no ownership index.
        for pattern in ("*.bin", "*.sha256", "*.part"):
            for item in root.glob(pattern):
                item.unlink(missing_ok=True)


def prune_cache(extra=0):
    config = get_settings()
    root = Path(config.resource_cache_dir)
    root.mkdir(parents=True, exist_ok=True)
    with FileLock(str(root / "eviction.lock"), timeout=120):
        entries = sorted(root.glob("*.bin"), key=lambda item: item.stat().st_mtime)
        total = sum(item.stat().st_size for item in entries)
        for entry in entries:
            if time.time() - entry.stat().st_mtime > config.resource_cache_idle_seconds or total + extra > config.resource_cache_max_bytes:
                total -= entry.stat().st_size
                entry.unlink(missing_ok=True)
                entry.with_suffix(".sha256").unlink(missing_ok=True)
        for entry in root.glob("*.part"):
            if time.time() - entry.stat().st_mtime > config.resource_cache_idle_seconds:
                entry.unlink(missing_ok=True)


def cached(root, key, length, digest=None, *, stream=False):
    target = root / f"{key}.bin"
    with FileLock(str(root / "eviction.lock"), timeout=120):
        if not target.exists():
            return None
        if stream:
            data = tempfile.TemporaryFile()
            with target.open("rb") as source:
                shutil.copyfileobj(source, data, 1024 * 1024)
            data.seek(0)
            checksum_value = hashlib.file_digest(data, "sha256").hexdigest()
            data.seek(0)
        else:
            data = target.read_bytes()
            checksum_value = hashlib.sha256(data).hexdigest()
        checksum = target.with_suffix(".sha256")
        expected = digest or (checksum.read_text() if checksum.exists() else None)
        if (target.stat().st_size == length and checksum_value == expected
                and time.time() - target.stat().st_mtime <= get_settings().resource_cache_idle_seconds):
            os.utime(target, None)
            return data
        if stream:
            data.close()
        target.unlink(missing_ok=True)
        checksum.unlink(missing_ok=True)
        return None


def read_stream(db, access, resource, version, *, revision):
    """完整素材走磁盘缓存及原有计量，返回由调用方关闭的文件。"""
    return read_bytes(db, access, resource, version, stream=True, revision=revision)


def read_bytes(db, access, resource, version, *, offset=0, limit=None, stream=False, revision=None):
    """Revalidate before cache access and meter only bytes actually fetched from storage."""
    from app.files.workspace import owned
    if access.session_hash:
        access = access.revalidate(db)
    from app.files.assets import PrivateVersion, source as resolve_source
    private = isinstance(resource, PrivateVersion)

    def verify():
        if private:
            resolve_source(db, access, resource.domain, dict(id=resource.id, version=1, revision=revision))
        else:
            owned(db, access, access.user_id, resource.id)

    verify()
    config = get_settings()
    root = Path(config.resource_cache_dir)
    root.mkdir(parents=True, exist_ok=True)
    length = min(version.size_bytes - offset, limit if limit is not None else version.size_bytes)
    if offset < 0 or length < 0:
        raise HTTPException(422, "读取范围无效")
    identity = f"{access.user_id}:{resource.id}:{resource.live_etag or version.content_hash}"
    key = hashlib.sha256(f"{identity}:{offset}:{length}".encode()).hexdigest()
    full_key = hashlib.sha256(f"{identity}:0:{version.size_bytes}".encode()).hexdigest()
    # A bounded lock stripe serializes all ranges of a resource version across API processes.
    stripe = hashlib.sha256(identity.encode()).hexdigest()[:2]
    with FileLock(str(root / f"{stripe}.lock"), timeout=120):
        if access.session_hash: access = access.revalidate(db)
        if private:
            verify()
        else:
            db.refresh(resource)
            owned(db, access, access.user_id, resource.id)
            db.refresh(version)
            if version.file_id != resource.id or version.deleted_at or version.available is False:
                raise HTTPException(404, "资源版本已删除或不可用")
            from app.files.operations import file_revision
            if revision and file_revision(resource) != revision:
                raise HTTPException(409, "素材已更新，请重新选择")
        full = cached(root, full_key, version.size_bytes, version.content_hash, stream=stream)
        if full is not None:
            return full if stream else full[offset:offset + length]
        data = None if key == full_key else cached(root, key, length)
        if data is not None:
            return data
        transfer = billing.reserve_download(db, access, length,
            f"model_read:{resource.id}:{version.version}")
        db.commit()
        data = tempfile.TemporaryFile() if stream else bytearray()
        digest = hashlib.sha256()
        received = 0
        try:
            if length:
                with download_range_fileobj(version.storage_key, offset, offset + length - 1) as source:
                    while received < length:
                        block = source.read(min(1024 * 1024, length - received))
                        if not block:
                            raise IOError("资源内容不完整")
                        billing.transfer_checkpoint(db, transfer, preparing=len(block))
                        db.commit()
                        billing.transfer_checkpoint(db, transfer, sent=len(block))
                        db.commit()
                        received += len(block)
                        digest.update(block)
                        if stream:
                            data.write(block)
                        else:
                            data.extend(block)
            if private:
                verify()
            elif revision:
                from app.files.business import resource_version
                resource_version(db, access, {"id": str(resource.id), "version": version.version, "revision": revision})
            if offset == 0 and length == version.size_bytes:
                actual_hash = digest.hexdigest()
                if version.content_hash and actual_hash != version.content_hash:
                    raise IOError("资源摘要校验失败")
                if not version.content_hash:
                    version.content_hash = actual_hash
                    resource.content_hash = actual_hash
            billing.transfer_checkpoint(db, transfer, finish="completed")
            if offset == 0 and length == version.size_bytes:
                version.available = True
            db.commit()
        except BaseException:
            if stream:
                data.close()
            db.rollback()
            billing.transfer_checkpoint(db, transfer, finish="failed")
            db.commit()
            raise
        try:
            if stream:
                store_bytes(root, key, data, length=length, digest=digest.hexdigest())
            else:
                store_bytes(root, key, data)
        except OSError:
            # Cache failure must not replay a successfully billed object transfer.
            logger.warning("Resource cache write failed", exc_info=True)
        if stream:
            data.seek(0)
            return data
        return bytes(data)


def store_bytes(root, key, data, *, length=None, digest=None):
    length = len(data) if length is None else length
    target = root / f"{key}.bin"
    if length <= get_settings().resource_cache_max_bytes:
        prune_cache(length)
        with FileLock(str(root / "eviction.lock"), timeout=120):
            # Recheck space while holding the global lock: another version may have completed.
            total = sum(item.stat().st_size for item in root.glob("*.bin"))
            if total + length > get_settings().resource_cache_max_bytes:
                return
            handle, temporary = tempfile.mkstemp(dir=root, suffix=".part")
            try:
                with os.fdopen(handle, "wb") as output:
                    if digest:
                        data.seek(0)
                        shutil.copyfileobj(data, output, 1024 * 1024)
                    else:
                        output.write(data)
                os.replace(temporary, target)
                target.with_suffix(".sha256").write_text(digest or hashlib.sha256(data).hexdigest())
            finally:
                Path(temporary).unlink(missing_ok=True)
