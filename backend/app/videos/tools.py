"""通过业务工具读取和调整用户保存的多轨项目。"""
from copy import deepcopy
from time import time

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from app.integrations.business_tools import BusinessTool
from .projects import Identifier, Snapshot, current_originals, owned, projects, save


class Inspect(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project_id: Identifier | None = None


class Position(BaseModel):
    model_config = ConfigDict(extra="forbid")
    clip_id: Identifier
    start_frame: int = Field(strict=True, ge=0, le=2**31 - 1)
    track_id: Identifier | None = None
    image_frames: int | None = Field(default=None, strict=True, ge=1, le=2**31 - 1)


class Arrange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project_id: Identifier
    revision: int = Field(strict=True, ge=1)
    positions: list[Position] = Field(min_length=1, max_length=500)


def inspect(db, access, payload, **_):
    if not payload.project_id:
        return {"projects": projects(db, access)}
    row = owned(db, access, payload.project_id)
    timeline = row.document.get("timeline") or {}
    return {"project_id": row.project_id, "name": row.document["name"], "revision": row.revision,
            "metadata": row.document.get("metadata"), "originals": current_originals(db, access, row),
            "tracks": timeline.get("tracks", []), "clips": [
                {k: item[k] for k in ("id", "trackId", "type", "mediaId", "label", "from", "durationInFrames") if k in item}
                for item in timeline.get("items", [])]}


def arrange(db, access, payload, **_):
    row = owned(db, access, payload.project_id, lock=True)
    if row.revision != payload.revision:
        raise HTTPException(409, "时间轴已更改，请重新读取项目")
    document = deepcopy(row.document)
    timeline = document.get("timeline") or {}
    items = {item["id"]: item for item in timeline.get("items", [])}
    tracks = {track["id"]: track for track in timeline.get("tracks", [])}
    moved = set()
    for change in payload.positions:
        item = items.get(change.clip_id)
        if not item or change.clip_id in moved:
            raise HTTPException(422, "片段不存在或重复")
        source = tracks.get(item["trackId"])
        target = tracks.get(change.track_id or item["trackId"])
        if not source or not target or source["locked"] or target["locked"] or target.get("isGroup"):
            raise HTTPException(409, "轨道不可编辑")
        if source.get("kind") != target.get("kind") or item.get("linkedGroupId"):
            raise HTTPException(422, "请保留音画关联和轨道类型")
        item.update(trackId=target["id"], **{"from": change.start_frame})
        if change.image_frames is not None:
            if item["type"] != "image":
                raise HTTPException(422, "只有静态图片可以直接设置展示帧数")
            item.update(durationInFrames=change.image_frames, sourceStart=0, sourceEnd=change.image_frames,
                        sourceDuration=change.image_frames, trimStart=0, trimEnd=0)
        moved.add(change.clip_id)
    # 整批排序结束后再检查重叠，允许一次交换两个镜头的位置。
    for key in moved:
        item = items[key]
        for other in items.values():
            if other is item or other["trackId"] != item["trackId"]:
                continue
            if (other["from"] < item["from"] + item["durationInFrames"]
                    and item["from"] < other["from"] + other["durationInFrames"]):
                raise HTTPException(409, "调整会覆盖同轨片段")
    document["updatedAt"] = int(time() * 1000)
    return save(row.project_id, Snapshot(revision=row.revision, document=document), db, access)


def declarations(db, access):
    yield BusinessTool("inspect_video_project", "查看视频工作台",
        "省略 project_id 列出项目，指定项目读取已保存的轨道、片段、素材版本和帧率。", Inspect, inspect)
    yield BusinessTool("arrange_video_clips", "编排视频时间轴",
        "按最新 revision 批量设置片段绝对起始帧、同类目标轨道和图片展示帧数。冲突时重新读取项目。", Arrange, arrange)
