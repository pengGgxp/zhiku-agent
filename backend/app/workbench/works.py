"""编辑快照的保存和版本校验；领域适配器拥有快照的结构及选区。"""
from dataclasses import dataclass
from typing import Callable
from uuid import UUID, uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import Text, cast, select, update

from app.files import business

from app.models import WorkbenchWork
from .contracts import Draft, Reference, Target, change, draft_change, message_target, resolve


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


@dataclass(frozen=True)
class Candidates:
    model: type
    column: object
    files: Callable
    remove: Callable

    def tasks(self, uid, ids):
        model = self.model
        return select(model).where(model.account_id == uid, model.workbench_work_id.in_(ids))

    def find(self, db, uid, work_id, identifier):
        query = self.tasks(uid, [work_id]).where(self.model.status.in_(("completed", "partial")),
            cast(self.column, Text).contains(identifier, autoescape=True))
        for task in db.scalars(query):
            for file in self.files(getattr(task, self.column.key)):
                if file["id"] == identifier:
                    return task, file
        raise HTTPException(409, "当前候选已失效")


def revisions(value, kind):
    if isinstance(value, list):
        return {rev for item in value for rev in revisions(item, kind)}
    if not isinstance(value, dict):
        return set()
    if value.get("id") and value.get("revision") == f"wb:{kind}:{value['id']}":
        return {value["revision"]}
    return revisions(list(value.values()), kind)


def release_unused(db, uid, kind, removed):
    """仍被其他草稿、候选或可复用任务引用的素材继续保留。"""
    if not removed:
        return []
    from .registry import editors
    candidates = editors()[kind].candidates
    task = candidates.model
    db.flush()
    # 只扫描本账号本域的引用元数据，不取生成中的加密二进制候选。
    remaining = set(removed)
    live = task.account_id == uid
    retained = (task.workbench_work_id.is_not(None) | task.workbench_version.is_(None))
    queries = [select(WorkbenchWork.state).where(WorkbenchWork.account_id == uid, WorkbenchWork.kind == kind),
               select(task.payload).where(live, retained),
               select(candidates.column).where(live, retained, task.status.in_(("completed", "partial", "cancelled")))]
    for query in queries:
        for value in db.scalars(query.execution_options(yield_per=100)):
            remaining.difference_update(revisions(value, kind))
            if not remaining:
                return []
    keys = [f"accounts/{uid}/business/{kind}/{rev.split(':')[-1]}" for rev in remaining]
    business.release(db, uid, kind, keys)
    return keys


def history(db, access, editor, offset, query=""):
    kind = editor.kind
    statement = select(WorkbenchWork).where(WorkbenchWork.account_id == access.user_id,
        WorkbenchWork.kind == kind)
    if query:
        statement = statement.where(WorkbenchWork.title.icontains(query, autoescape=True))
    rows = db.scalars(statement.order_by(WorkbenchWork.updated_at.desc(), WorkbenchWork.id)
        .offset(offset).limit(31)).all()
    items = {row.id: {k: v for k, v in view(row).items() if k != "state"} for row in rows[:30]}
    candidates = editor.candidates
    model = candidates.model
    tasks = candidates.tasks(access.user_id, items)
    for identifier in db.scalars(tasks.with_only_columns(model.workbench_work_id).distinct()):
        items[identifier]["started"] = True
    covers = tasks.with_only_columns(model.workbench_work_id, candidates.column).where(
        model.status.in_(("completed", "partial"))).order_by(model.created_at.desc())
    for identifier, outputs in db.execute(covers):
        files = candidates.files(outputs)
        if files:
            items[identifier].setdefault("cover", files[0])
            items[identifier]["count"] = items[identifier].get("count", 0) + len(files)
    return {"items": list(items.values()),
            "next_offset": offset + 30 if len(rows) > 30 else None}


def save(db, access, kind, payload, state, identifier=None):
    removed = set()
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
        old = versioned(db, access, kind, target, lock=True)
        removed = revisions(old.state, kind) - revisions(state, kind)
        changed = db.execute(update(WorkbenchWork).where(WorkbenchWork.id == identifier,
            WorkbenchWork.version == target.version).values(title=payload.title, state=state,
            version=target.version + 1))
        if not changed.rowcount:
            raise HTTPException(409, "作品已变化，请重新读取")
    db.flush()
    result = view(owned(db, access, kind, identifier))
    keys = release_unused(db, access.user_id, kind, removed)
    db.commit()
    if keys:
        business.cleanup(db, keys)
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
    candidates: Candidates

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
            if ref.selection and set(ref.selection) == {"candidate_id"} and isinstance(ref.selection["candidate_id"], str) and len(ref.selection["candidate_id"]) == 36:
                self.candidates.find(db, access.user_id, work.id, ref.selection["candidate_id"])
            elif ref.selection is not None:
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

    def edit_creation_prompt(self, db, access, payload, *, runtime, agent_tool_execution_id=None, **_):
        raw = message_target(db, access, runtime, agent_tool_execution_id)
        if not raw or raw.get("kind") != f"{self.kind}_creation" or not raw.get("draft_id"):
            raise HTTPException(409, "请先在当前消息引用要修改的草稿")
        reference = resolve(db, access, raw)
        text = self.suggestion(reference, payload.text)
        return {"summary": "已更新草稿提示词", "draft_change": draft_change(self.kind, reference, text)}
