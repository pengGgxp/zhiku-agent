"""消息中的版本化作品定位，以及需要显式采用的草稿建议。"""
from dataclasses import dataclass
from typing import Callable
from uuid import UUID

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import select

from app.models import AgentToolExecution, ChatMessage


class Target(BaseModel):
    model_config = ConfigDict(extra="forbid")
    work_id: UUID
    version: int = Field(ge=1, strict=True)


class Reference(Target):
    kind: str
    selection: dict | None = Field(default=None, max_length=8)


class Draft(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: str
    draft_id: UUID
    version: int = Field(ge=1, strict=True)


@dataclass(frozen=True)
class Collaboration:
    kind: str
    resolve: Callable
    change_tools: tuple[str, ...] = ()
    candidate_tools: tuple[str, ...] = ()
    suggestion: Callable | None = None
    draft_change_tools: tuple[str, ...] = ()


def resolve(db, access, value, *, optional=False):
    """每次重新校验；不可用引用只在对应工作台操作中报错。"""
    from .registry import adapters

    if value is None:
        return None
    try:
        if not isinstance(value, dict):
            value = value.model_dump(mode="json", exclude_none=True)
        kind = value.get("kind", "")
        adapter = adapters().get(kind.removesuffix("_creation")) if isinstance(kind, str) else None
        if not adapter:
            raise HTTPException(422, "不支持此工作台引用")
        return adapter.resolve(db, access, value)
    except ValidationError:
        if not optional:
            raise HTTPException(422, "工作台引用无效") from None
    except HTTPException as exc:
        if not optional or exc.status_code not in (403, 404, 409, 410, 422, 502, 503, 504):
            raise
    return None


def message_target(db, access, runtime, execution_id):
    """只用经验证的本轮消息定位目标，忽略模型自报的账号和上下文。"""
    from app.agent.tool_jobs import owner_active, validate_owner

    if not (execution_id and runtime.request_id and runtime.message_id):
        raise HTTPException(409, "缺少工作台操作的消息上下文")
    validate_owner(db, execution_id, access, request_id=runtime.request_id)
    if not owner_active(db, execution_id):
        raise HTTPException(409, "本轮协作已结束，请重新选择")
    execution = db.get(AgentToolExecution, execution_id)
    message = db.get(ChatMessage, runtime.message_id)
    if not message or message.role != "assistant" or message.request_id != runtime.request_id or (
            message.conversation_id != execution.conversation_id):
        raise HTTPException(404, "工作台消息不存在")
    ref = db.scalar(select(ChatMessage.work_reference).where(
        ChatMessage.conversation_id == message.conversation_id,
        ChatMessage.sequence == message.sequence - 1, ChatMessage.role == "user"))
    from app.conversations.jobs import accepted_steering
    for block in accepted_steering(db, runtime.request_id):
        if block.get("work_reference"):
            ref = block["work_reference"]
    if ref and ref.get("kind") == "unavailable":
        raise HTTPException(409, "作品引用已失效，请重新选择")
    return ref


def require_target(reference, kind, work_id, version):
    if (not reference or reference.get("kind") != kind or reference.get("work_id") != str(work_id)
            or reference.get("version") != version):
        raise HTTPException(409, "作品或版本与当前消息引用不一致，请重新选择")


def change(kind, result, **fields):
    return {"kind": kind, "work_id": result["work_id"], "version": result["version"], **fields}


def draft_change(kind, reference, text):
    return {"kind": kind, "draft_id": reference["draft_id"], "version": reference.get("version", 1), "text": text}


class Suggestion(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    text: str = Field(min_length=1, max_length=12000)


def propose(db, access, payload, *, runtime, agent_tool_execution_id=None, **_):
    from .registry import adapters

    reference = resolve(db, access, message_target(db, access, runtime, agent_tool_execution_id))
    kind = reference and reference.get("kind", "").removesuffix("_creation")
    adapter = adapters().get(kind)
    if not (adapter and adapter.suggestion and reference.get("draft_id")):
        raise HTTPException(409, "当前消息未引用可建议的草稿")
    draft = {"kind": kind, "draft_id": reference["draft_id"], "version": reference.get("version") or 1}
    return {"summary": "已提供草稿建议", "draft_suggestion": {**draft, "text": adapter.suggestion(reference, payload.text)}}


def event_fields(name, result):
    """只发布平台注册工具的结构化结果。"""
    from .registry import adapters

    if name == "suggest_workbench_draft" and result.get("draft_suggestion"):
        return {"draft_suggestion": result["draft_suggestion"]}
    for kind, adapter in adapters().items():
        if name in adapter.change_tools and result.get("work_change", {}).get("kind") == kind:
            return {"work_change": result["work_change"]}
        if name in adapter.draft_change_tools and result.get("draft_change", {}).get("kind") == kind:
            return {"draft_change": result["draft_change"]}
        if name in adapter.candidate_tools and result.get("work_id") and result.get("task_id"):
            candidate = {"kind": kind, "work_id": result["work_id"], "task_id": result["task_id"]}
            if "work_version" in result:
                candidate["version"] = result["work_version"]
            return {"work_candidate": candidate}
    return {}


def generation_target(db, access, runtime, execution_id, kind):
    """沿用原工具的独立生成；引用了本域作品时只允许绑定该版本。"""
    if not getattr(runtime, "message_id", None):
        return None
    raw = message_target(db, access, runtime, execution_id)
    if not raw:
        return None
    if raw.get("draft_id"):
        raise HTTPException(409, "草稿尚未保存，不能提交生成任务")
    if raw.get("kind") == kind:
        return Reference.model_validate(resolve(db, access, raw))
    return None


def task_fields(row):
    if not row.workbench_work_id:
        return {}
    return {"work_id": str(row.workbench_work_id), "work_version": row.workbench_version}
