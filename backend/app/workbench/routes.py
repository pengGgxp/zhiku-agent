"""按领域保存独立编辑快照，不以任务或文件代替作品。"""
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response

from app.files import business
from app.files.preview_access import ResourcePreviewRequest, grant
from app.files.operations import storage

from app.identity.auth import get_access
from app.infra.db import get_db
from app.files import assets
from . import works
from .contracts import Target
from .registry import editors

router = APIRouter(prefix="/workbench/{kind}", tags=["workbench"])


def editing(kind: str):
    if kind not in editors():
        raise HTTPException(404, "工作台不存在")
    return editors()[kind]


@router.get("/works")
def history(offset: int = Query(0, ge=0), q: str = Query("", max_length=120),
            editor=Depends(editing), db=Depends(get_db), access=Depends(get_access)):
    return works.history(db, access, editor, offset, q.strip())


@router.get("/works/{identifier}")
def read(identifier: UUID, editor=Depends(editing), db=Depends(get_db), access=Depends(get_access)):
    return works.view(works.owned(db, access, editor.kind, identifier))


@router.post("/works", status_code=201)
def create(payload: works.Save, editor=Depends(editing), db=Depends(get_db), access=Depends(get_access)):
    return save(payload, None, editor, db, access)


@router.put("/works/{identifier}")
def save(payload: works.Save, identifier: UUID, editor=Depends(editing),
         db=Depends(get_db), access=Depends(get_access)):
    state = editor.validate(payload.state)
    business.lock_workspace(db, access.user_id)
    editor.pin(db, access, state)
    return works.save(db, access, editor.kind, payload, state, identifier)


@router.delete("/works/{identifier}")
def remove(identifier: UUID, version: int = Query(ge=1), editor=Depends(editing),
           db=Depends(get_db), access=Depends(get_access)):
    business.lock_workspace(db, access.user_id)
    work = works.versioned(db, access, editor.kind, Target(work_id=identifier, version=version), lock=True)
    removed = works.revisions(work.state, editor.kind)
    candidates = editor.candidates
    query = candidates.tasks(access.user_id, [work.id])
    if db.scalar(query.with_only_columns(candidates.model.id).where(
            candidates.model.status.not_in(("completed", "partial", "failed", "cancelled")))):
        raise HTTPException(409, "请先处理尚未结束的生成任务")
    for task in db.scalars(query):
        removed.update(works.revisions(task.payload, editor.kind))
        removed.update(works.revisions(getattr(task, candidates.column.key), editor.kind))
        task.workbench_work_id = None
        setattr(task, candidates.column.key, [] if isinstance(getattr(task, candidates.column.key), list) else None)
    db.delete(work)
    keys = works.release_unused(db, access.user_id, editor.kind, removed)
    db.commit()
    business.cleanup(db, keys)
    return {"deleted": True}


@router.delete("/works/{identifier}/candidates/{file_id}")
def discard(identifier: UUID, file_id: UUID, version: int = Query(ge=1), editor=Depends(editing),
            db=Depends(get_db), access=Depends(get_access)):
    business.lock_workspace(db, access.user_id)
    work = works.versioned(db, access, editor.kind, Target(work_id=identifier, version=version), lock=True)
    task, file = editor.candidates.find(db, access.user_id, work.id, str(file_id))
    editor.candidates.remove(task, str(file_id))
    keys = works.release_unused(db, access.user_id, editor.kind, works.revisions(file, editor.kind))
    db.commit()
    business.cleanup(db, keys)
    return {"deleted": True}


@router.get('/files/{identifier}')
def detail(identifier: UUID, editor=Depends(editing), db=Depends(get_db), access=Depends(get_access)):
    return assets.private(db, access, editor.kind, identifier).view()


@router.post('/files/{identifier}/preview-access')
def preview(identifier: UUID, payload: ResourcePreviewRequest, response: Response, editor=Depends(editing),
            db=Depends(get_db), access=Depends(get_access)):
    item = assets.private(db, access, editor.kind, identifier)
    if payload.file_revision != item.live_etag:
        raise HTTPException(409, '素材已变化')
    return grant(storage(db), item.storage_key, identifier=item.id, filename=item.path,
                 content_type=item.content_type, expected=payload.revision, response=response)


@router.head("/files/{identifier}/download", include_in_schema=False)
@router.get("/files/{identifier}/download")
def download(identifier: UUID, request: Request, preview: bool = False, revision: str | None = None,
             editor=Depends(editing), db=Depends(get_db), access=Depends(get_access)):
    item = assets.private(db, access, editor.kind, identifier)
    if revision and revision != item.live_etag:
        raise HTTPException(409, '素材已变化')
    return business.download(db, access, request, editor.kind, item.storage_key, filename=item.path,
                             resource=f'workbench:{editor.kind}:{identifier}', inline=preview)


@router.post('/files/{identifier}/export')
def export(identifier: UUID, editor=Depends(editing), db=Depends(get_db), access=Depends(get_access)):
    from app.files.cache import read_stream
    from app.files.operations import workspace_lock
    with workspace_lock(db, access.user_id):
        item = assets.private(db, access, editor.kind, identifier)
        business.get(db, access.user_id, editor.kind, item.storage_key)
        if not item.content_hash:
            raise HTTPException(422, "请选择生成候选导出")
        with read_stream(db, access, item, item, revision=item.live_etag) as stream:
            result = business.deliver(db, access, f'{editor.kind}s/{item.path}', stream, item.size_bytes,
                                      item.content_hash, item.content_type, uploaded=[])
            db.commit()
            return result
