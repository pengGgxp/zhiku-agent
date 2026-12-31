"""按领域保存独立编辑快照，不以任务或文件代替作品。"""
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query

from app.identity.auth import get_access
from app.infra.db import get_db
from . import works
from .contracts import Target
from .registry import editors

router = APIRouter(prefix="/workbench/{kind}/works", tags=["workbench"])


def editing(kind: str):
    if kind not in editors():
        raise HTTPException(404, "工作台不存在")
    return editors()[kind]


@router.get("")
def history(offset: int = Query(0, ge=0), editor=Depends(editing), db=Depends(get_db), access=Depends(get_access)):
    return works.history(db, access, editor.kind, offset)


@router.get("/{identifier}")
def read(identifier: UUID, editor=Depends(editing), db=Depends(get_db), access=Depends(get_access)):
    return works.view(works.owned(db, access, editor.kind, identifier))


@router.post("", status_code=201)
def create(payload: works.Save, editor=Depends(editing), db=Depends(get_db), access=Depends(get_access)):
    return save(payload, None, editor, db, access)


@router.put("/{identifier}")
def save(payload: works.Save, identifier: UUID, editor=Depends(editing),
         db=Depends(get_db), access=Depends(get_access)):
    state = editor.validate(payload.state)
    editor.pin(db, access, state)
    return works.save(db, access, editor.kind, payload, state, identifier)


@router.delete("/{identifier}")
def remove(identifier: UUID, version: int = Query(ge=1), editor=Depends(editing),
           db=Depends(get_db), access=Depends(get_access)):
    work = works.versioned(db, access, editor.kind, Target(work_id=identifier, version=version), lock=True)
    db.delete(work)
    db.commit()
    return {"deleted": True}
