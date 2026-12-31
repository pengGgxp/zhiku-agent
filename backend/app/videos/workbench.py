"""视频工作台保存素材角色和当前规格，不增加时间轴。"""
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from app.workbench.works import Editing
from .service import Source, source_file


class Asset(Source):
    path: str = Field(max_length=2048)
    content_type: str = Field(max_length=255)


class Models(BaseModel):
    model_config = ConfigDict(extra="forbid")
    video_generation: str = Field(default="", max_length=64)
    video_edit: str = Field(default="", max_length=64)


class State(BaseModel):
    model_config = ConfigDict(extra="forbid")
    prompt: str = Field(max_length=12000)
    assets: dict[Literal["首帧", "参考图", "原片"], Asset] = Field(default_factory=dict, max_length=1)
    selection: Models = Field(default_factory=Models)
    duration: int | None = Field(default=None, ge=1)
    size: str | None = Field(default=None, max_length=64)


def pin(db, access, state):
    for role, item in state["assets"].items():
        resource, version = source_file(db, access, {"video" if role == "原片" else "first_frame": item})
        item.update(path=resource.path, content_type=version.content_type)


def selection(db, access, work, value):
    if not any(value == {"role": role} for role in work.state["assets"]):
        raise HTTPException(409, "视频素材已变化")
    pin(db, access, work.state)


editor = Editing("video", State, selection, ("create_video", "video_status"), "视频", pin, 12000)
