"""用户音频作品与任务。"""
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request

from app.files import business
from app.identity.auth import get_access
from app.infra.db import get_db
from app.models import AudioTask
from . import records, tasks, voices, transcription

router = APIRouter(prefix="/audio", tags=["audio"])


@router.get("/transcription")
def config(db=Depends(get_db), access=Depends(get_access)):
    return transcription.config(db, access.user_id)


@router.put("/transcription/speaker")
def rename(payload: transcription.Rename, db=Depends(get_db), access=Depends(get_access)):
    return transcription.rename(db, access.user_id, payload)


@router.get("/voices")
def library(db=Depends(get_db), access=Depends(get_access)):
    return voices.library(db, access.user_id)


@router.post("/voices")
def manage(payload: voices.Change, idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
           db=Depends(get_db), access=Depends(get_access)):
    return voices.change(db, access, payload, idempotency_key=idempotency_key)


@router.api_route("/voices/{key}/sample", methods=["GET", "HEAD"])
def sample(key: str, request: Request, db=Depends(get_db), access=Depends(get_access)):
    row = voices.get(db, access.user_id, key)
    if not row.object_key:
        raise HTTPException(404, "尚无样音")
    return business.download(db, access, request, "audio", row.object_key,
        filename="sample", resource=f"voice:{row.id}", inline=True)


@router.get("/works")
def history(offset: int = Query(0, ge=0), db=Depends(get_db), access=Depends(get_access)):
    return records.history(db, access.user_id, offset)


@router.get("/works/{identifier}")
def work(identifier: UUID, db=Depends(get_db), access=Depends(get_access)):
    return records.detail(db, access.user_id, identifier)


@router.put("/script")
def script(payload: records.Script, db=Depends(get_db), access=Depends(get_access)):
    return records.save_script(db, access.user_id, payload)


@router.put("/segments")
def edit(payload: records.Edit, db=Depends(get_db), access=Depends(get_access)):
    return records.edit(db, access.user_id, payload)


@router.delete("/works/{identifier}")
def remove(identifier: UUID, version: int = Query(ge=1), db=Depends(get_db), access=Depends(get_access)):
    return records.remove(db, access.user_id, identifier, version)


@router.post("/tasks", status_code=202)
def submit(payload: tasks.Submit, idempotency_key: str = Header(min_length=1, max_length=100),
           db=Depends(get_db), access=Depends(get_access)):
    return tasks.submit(db, access, payload, f"user:{idempotency_key}")


@router.post("/tasks/control")
def control(payload: tasks.Control, db=Depends(get_db), access=Depends(get_access)):
    return tasks.control(db, access, payload)


@router.get("/tasks/{identifier}")
def task(identifier: UUID, db=Depends(get_db), access=Depends(get_access)):
    return records.task_view(records.owned(db, access.user_id, AudioTask, identifier))


@router.api_route("/tasks/{identifier}/content", methods=["GET", "HEAD"])
def content(identifier: UUID, request: Request, inline: bool = False, db=Depends(get_db), access=Depends(get_access)):
    row = records.owned(db, access.user_id, AudioTask, identifier)
    if not row.object_key:
        raise HTTPException(404, "素材不存在")
    return business.download(db, access, request, "audio", row.object_key,
        filename=str(identifier),
        resource=f"audio:{identifier}", inline=inline)
