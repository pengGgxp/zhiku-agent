"""编辑快照的保存和版本校验；领域适配器拥有快照的结构及选区。"""
from dataclasses import dataclass
from typing import Callable
from uuid import UUID, uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import select, update

from app.models import WorkbenchWork
from .contracts import Draft, Reference, Target, change, message_target


class Save(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    title: str = Field(min_length=1, max_length=120)
    version: int | None = Field(default=None, ge=1, strict=True)
    state: dict


class Prompt(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    text: str = Field(min_length=1, max_length=12000)


def owned(db, access, kind, identifier, *, lock=False):
    query = select(WorkbenchWork).where(WorkbenchWork.account_id == access.user_id,
        WorkbenchWork.kind == kind, WorkbenchWork.id == identifier).execution_options(populate_existing=True)
    work = db.scalar(query.with_for_update() if lock else query)
    if work is None:
        raise HTTPException(404, "作品不存在或不可用")
    return work


def versioned(db, access, kind, target, *, lock=False):
    work = owned(db, access, kind, target.work_id, lock=lock)
    if work.version != target.version:
        raise HTTPException(409, "作品已变化，请重新读取")
    return work


def view(work):
    return {"work_id": str(work.id), "kind": work.kind, "title": work.title, "version": work.version,
            "state": work.state, "updated_at": work.updated_at.isoformat()}


def history(db, access, kind, offset):
    rows = db.scalars(select(WorkbenchWork).where(WorkbenchWork.account_id == access.user_id,
        WorkbenchWork.kind == kind).order_by(WorkbenchWork.updated_at.desc(), WorkbenchWork.id)
        .offset(offset).limit(31)).all()
    return {"items": [{k: v for k, v in view(row).items() if k != "state"} for row in rows[:30]],
            "next_offset": offset + 30 if len(rows) > 30 else None}


def save(db, access, kind, payload, state, identifier=None):
    if identifier is None:
        if payload.version is not None:
            raise HTTPException(422, "新作品不能指定版本")
        identifier = uuid4()
        db.add(WorkbenchWork(id=identifier, account_id=access.user_id, kind=kind,
                            title=payload.title, version=1, state=state))
    else:
        if payload.version is None:
            raise HTTPException(422, "更新作品需要当前版本")
        target = Target(work_id=identifier, version=payload.version)
        versioned(db, access, kind, target, lock=True)
        changed = db.execute(update(WorkbenchWork).where(WorkbenchWork.id == identifier,
            WorkbenchWork.version == target.version).values(title=payload.title, state=state,
            version=target.version + 1))
        if not changed.rowcount:
            raise HTTPException(409, "作品已变化，请重新读取")
    db.flush()
    result = view(owned(db, access, kind, identifier))
    db.commit()
    return result


@dataclass(frozen=True)
class Editing:
    kind: str
    state: type[BaseModel]
    selection: Callable
    candidate_tools: tuple[str, ...]
    label: str
    pin: Callable
    prompt_limit: int

    def validate(self, value):
        try:
            return self.state.model_validate(value).model_dump(mode="json")
        except ValidationError as exc:
            raise HTTPException(422, "工作台编辑状态无效") from exc

    def resolve(self, db, access, value):
        if value["kind"] == f"{self.kind}_creation":
            ref = Draft.model_validate(value)
        else:
            ref = Reference.model_validate(value)
            work = versioned(db, access, self.kind, ref)
            if ref.selection is not None:
                self.selection(db, access, work, ref.selection)
        return ref.model_dump(mode="json", exclude_none=True)

    def suggestion(self, _reference, text):
        if len(text) > self.prompt_limit:
            raise HTTPException(422, "提示词建议过长")
        return text

    def edit_prompt(self, db, access, payload, *, runtime, agent_tool_execution_id=None, **_):
        raw = message_target(db, access, runtime, agent_tool_execution_id)
        if not raw or raw.get("kind") != self.kind:
            raise HTTPException(409, "请先在当前消息引用要修改的作品")
        self.resolve(db, access, raw)
        target = Reference.model_validate(raw)
        work = versioned(db, access, self.kind, target)
        previous = int(work.version)
        state = self.validate({**work.state, "prompt": self.suggestion(raw, payload.text)})
        if state == work.state:
            return {"summary": "作品提示词未变化"}
        result = save(db, access, self.kind, Save(title=work.title, version=previous, state=state), state, work.id)
        return {"summary": "已更新作品提示词", "work_change": change(self.kind, result, previous_version=previous)}
