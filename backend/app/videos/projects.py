"""用户和 Agent 共用的视频项目。素材只保存资源引用，不保存访问链接。"""
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert

from app.files.operations import file_revision
from app.identity.auth import get_access
from app.infra.db import get_db
from app.models import VideoProject, WorkspaceFile

router = APIRouter(prefix="/video-projects", tags=["videos"])
Identifier = Annotated[str, Field(pattern=r"^[a-zA-Z0-9_-]{1,128}$")]


class Snapshot(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=0, strict=True)
    document: dict


class Original(BaseModel):
    id: UUID
    revision: str


def owned(db, access, project_id, *, lock=False):
    project = db.get(VideoProject, (access.user_id, project_id), with_for_update=lock, populate_existing=True)
    if not project:
        raise HTTPException(404, "视频项目不存在")
    return project


def current_originals(db, access, project):
    if not project.originals:
        return {}
    files = db.scalars(select(WorkspaceFile).where(
        WorkspaceFile.owner_user_id == access.user_id, WorkspaceFile.account_id == access.user_id,
        WorkspaceFile.deleted_at.is_(None),
        WorkspaceFile.id.in_([UUID(ref["id"]) for ref in project.originals.values()])))
    versions = {str(row.id): file_revision(row) for row in files}
    return {key: ref for key, ref in project.originals.items() if versions.get(ref["id"]) == ref["revision"]}


@router.get("")
def projects(db=Depends(get_db), access=Depends(get_access)):
    rows = db.execute(select(VideoProject.project_id, VideoProject.revision,
        VideoProject.document["name"].as_string()).where(VideoProject.account_id == access.user_id)
        .order_by(VideoProject.updated_at.desc()))
    return [{"id": key, "revision": revision, "name": name} for key, revision, name in rows]


@router.get("/{project_id}")
def read(project_id: Identifier, db=Depends(get_db), access=Depends(get_access)):
    project = owned(db, access, project_id)
    return {"revision": project.revision, "document": project.document,
            "originals": current_originals(db, access, project)}


@router.put("/{project_id}")
def save(project_id: Identifier, payload: Snapshot, db=Depends(get_db), access=Depends(get_access)):
    document = payload.document
    if document.get("id") != project_id or not isinstance(document.get("name"), str):
        raise HTTPException(422, "视频项目标识或名称无效")
    if not payload.revision:
        db.execute(insert(VideoProject).values(account_id=access.user_id, project_id=project_id,
            revision=1, document=document, originals={}).on_conflict_do_nothing())
    project = owned(db, access, project_id, lock=True)
    if project.document != document:
        if project.revision != payload.revision:
            raise HTTPException(409, "项目已有其他修改，本地剪辑已保留，请先核对版本")
        project.document = document
        project.revision += 1
    revision = project.revision
    db.commit()
    return {"revision": revision}


@router.put("/{project_id}/originals/{media_id}")
def link(project_id: Identifier, media_id: Identifier, payload: Original,
         db=Depends(get_db), access=Depends(get_access)):
    project = owned(db, access, project_id, lock=True)
    resource = db.scalar(select(WorkspaceFile).where(WorkspaceFile.id == payload.id,
        WorkspaceFile.owner_user_id == access.user_id, WorkspaceFile.account_id == access.user_id,
        WorkspaceFile.deleted_at.is_(None)))
    if not resource or file_revision(resource) != payload.revision:
        raise HTTPException(409, "原始素材已更改或不可用")
    ref = payload.model_dump(mode="json")
    if project.originals.get(media_id, ref) != ref:
        raise HTTPException(409, "该素材已关联其他版本")
    project.originals = {**project.originals, media_id: ref}
    db.commit()
    return ref
