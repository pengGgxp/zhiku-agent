"""图片工作台的编辑状态与参考图选区。"""
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from app.files.assets import source
from app.models import ImageTask
from app.workbench.works import Editing, Candidates
from .schemas import Reference


class Picture(Reference):
    revision: str = Field(min_length=1, max_length=256)
    name: str = Field(max_length=1024)


class Choice(BaseModel):
    model_config = ConfigDict(extra="forbid")
    size: str = Field(max_length=40)
    quality: str = Field(max_length=40)


class State(BaseModel):
    model_config = ConfigDict(extra="forbid")
    prompt: str = Field(max_length=12000)
    selected: str = Field(default="", max_length=64)
    choice: Choice | None = None
    count: int = Field(default=1, ge=1, le=4)
    quantity: int = Field(default=1, ge=1, le=8)
    refs: list[Picture] = Field(default_factory=list, max_length=8)


def pin(db, access, state):
    for item in state["refs"]:
        _, version = source(db, access, "image", item, claim=True)
        if version.content_type not in ("image/png", "image/jpeg", "image/webp"):
            raise HTTPException(422, "参考图格式不可用")


def selection(db, access, work, value):
    for item in work.state["refs"]:
        if value == {"reference_id": item["id"]}:
            source(db, access, "image", item)
            return
    raise HTTPException(409, "参考图选区已失效")


def remove(task, identifier):
    task.outputs = [o for o in task.outputs if o.get("resource", {}).get("id") != identifier]


candidates = Candidates(ImageTask, ImageTask.outputs, lambda outputs: [o["resource"] for o in outputs if o.get("resource")], remove)
editor = Editing("image", State, selection, ("generate_image", "edit_image"), "图片", pin, 12000, candidates)
