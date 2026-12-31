"""工作台不可变文件：对象键只由当前账号、已注册的域和随机编号组成。"""
from dataclasses import dataclass
from pathlib import PurePosixPath
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import select

from app.files import business, operations
from app.models import BusinessFile
from app.storage_models import FileUpload


@dataclass
class PrivateVersion:
    id: UUID
    domain: str
    storage_key: str
    content_type: str
    size_bytes: int
    content_hash: str
    path: str
    version: int = 1

    @property
    def live_etag(self):
        return f"wb:{self.domain}:{self.id}"

    def view(self):
        url = f"/workbench/{self.domain}/files/{self.id}/download"
        return dict(id=str(self.id), version=1, revision=self.live_etag, path=self.path,
                    size_bytes=self.size_bytes, content_type=self.content_type, source="workbench",
                    availability="available", download_url=url, preview_url=url + "?preview=true")


def describe(row, domain, name):
    return PrivateVersion(UUID(row.object_key.rsplit('/', 1)[1]), domain, row.object_key,
                          row.content_type, row.size_bytes, row.content_hash, name)


def sealed(upload, domain):
    name = PurePosixPath(upload.path).name
    formats = {'.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp'}
    if domain == 'video':
        formats['.mp4'] = 'video/mp4'
    mime = formats.get(PurePosixPath(name).suffix.lower())
    if not mime:
        raise HTTPException(415, '不支持这种素材格式')
    return PrivateVersion(UUID(upload.object_key.rsplit('/', 1)[1]), domain, upload.object_key,
                          mime, upload.size_bytes, '', name)


def private(db, access, domain, identifier, *, claim=False):
    from app.files.uploads import owned
    key = f"accounts/{access.user_id}/business/{domain}/{identifier}"
    row = db.get(BusinessFile, key, populate_existing=True)
    if row and row.domain == domain and row.account_id == access.user_id:
        suffix = {'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/png': 'png', 'video/mp4': 'mp4'}[row.content_type]
        return describe(row, domain, f'{identifier}.{suffix}')
    upload = db.scalar(select(FileUpload).where(FileUpload.account_id == access.user_id,
        FileUpload.object_key == key, FileUpload.source == f'{domain}_asset', FileUpload.state == 'sealed'))
    if not upload:
        raise HTTPException(404, '素材不存在或已移除')
    upload = owned(db, access, upload.id)
    if upload.state != 'sealed':
        raise HTTPException(409, '素材状态已改变，请重试')
    result = sealed(upload, domain)
    if claim:
        business.capture(db, access.user_id, domain, operations.storage(db), key, upload.size_bytes,
                         result.content_type, upload=upload, etag=upload.revision)
    return result


def source(db, access, domain, ref, *, require_revision=True, claim=False):
    if not (ref.get('revision') or '').startswith('wb:'):
        return business.resource_version(db, access, ref, require_revision=require_revision)
    item = private(db, access, domain, UUID(str(ref['id'])), claim=claim)
    if not claim:
        business.get(db, access.user_id, domain, item.storage_key)
    if ref['version'] != 1 or item.live_etag != ref['revision']:
        raise HTTPException(409, '素材与当前工作台不匹配')
    return item, item


def output(db, access, task, domain, path, stream, size, digest, mime, *, uploaded):
    """独立聊天任务沿用原交付入口；绑定作品的任务只创建私有候选。"""
    if not task.workbench_work_id:
        return business.deliver(db, access, path, stream, size, digest, mime, uploaded=uploaded)
    row = business.put_stream(db, access.user_id, domain, stream, size, mime, digest)
    return describe(row, domain, PurePosixPath(path).name).view()
