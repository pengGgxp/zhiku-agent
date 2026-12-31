"""共用的作品、片段版本和不可变素材。"""
from typing import Literal
from uuid import UUID, uuid4

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select

from app.files.quotas import lock_workspace
from app.files import business
from app.models import AudioTask, AudioVoice, AudioWork


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class AudioCreation(Input):
    """尚无作品时，仅引用创作方向和可选的账号声音。"""

    kind: Literal["audio_creation"]
    mode: Literal["文字配音", "长文朗读", "多人对白", "声音设计"]
    draft_id: UUID | None = None
    version: int | None = Field(default=None, ge=1, strict=True)
    voice_id: str | None = Field(default=None, min_length=1, max_length=100)


class AudioReference(BaseModel):
    """选区位置按 Unicode 码点计数，右端不包含在选区内。"""

    model_config = ConfigDict(extra="forbid")
    kind: Literal["audio"]
    work_id: UUID
    task_id: UUID | None = None
    version: int = Field(ge=1, strict=True)
    segment: str | None = Field(default=None, min_length=1, max_length=80)
    start: int | None = Field(default=None, ge=0, strict=True)
    end: int | None = Field(default=None, ge=1, strict=True)


def resolve_reference(db, uid, value):
    """按发送时的作品和片段核验，失效时禁止回退到其他版本。"""
    if isinstance(value, AudioCreation) or isinstance(value, dict) and value.get("kind") == "audio_creation":
        from .voices import get
        creation = AudioCreation.model_validate(value)
        if creation.voice_id:
            get(db, uid, creation.voice_id)
        return creation.model_dump(mode="json", exclude_none=True)
    ref = AudioReference.model_validate(value)
    work = owned(db, uid, AudioWork, ref.work_id)
    if work.version != ref.version:
        raise HTTPException(409, "作品已变化，请重新选择")
    if ref.task_id:
        task = owned(db, uid, AudioTask, ref.task_id)
        if task.work_id != work.id or (ref.segment and task.request.get("segment") != ref.segment):
            raise HTTPException(409, "任务与作品或片段不匹配，请重新选择")
    segment = work.segments.get(ref.segment)
    if ref.segment is not None and segment is None:
        raise HTTPException(409, "片段已变化，请重新选择")
    if ref.start is not None or ref.end is not None:
        if not (segment and ref.start is not None and ref.end is not None
                and ref.start < ref.end <= len(segment["text"])):
            raise HTTPException(409, "选区已失效，请重新选择")
    return ref.model_dump(mode="json", exclude_none=True)


class Edit(Input):
    work_id: UUID
    version: int = Field(ge=1)
    segment: str = Field(min_length=1, max_length=80)
    text: str = Field(max_length=50000)
    candidate_id: UUID | None = None
    undo: bool = False


class Line(Input):
    segment: str = Field(min_length=1, max_length=80)
    text: str = Field(max_length=50000)
    role: str = Field(default="", max_length=80)
    voice_id: str = Field(default="", max_length=100)
    model_id: UUID | None = None
    rate: float = Field(default=1, ge=0.5, le=2)
    pitch: float = Field(default=1, ge=0.5, le=2)


class Script(Input):
    work_id: UUID | None = None
    version: int | None = Field(default=None, ge=1)
    lines: list[Line] = Field(min_length=1, max_length=500)


def owned(db, uid, table, identifier, *, lock=False):
    stmt = select(table).where(table.id == identifier, table.account_id == uid)
    if lock:
        stmt = stmt.with_for_update()
    row = db.scalar(stmt.execution_options(populate_existing=True))
    if not row or isinstance(row, AudioTask) and not row.work_id:
        raise HTTPException(404, "音频作品或任务不存在")
    return row


def is_transcript(work):
    return work.segments.get("transcript", {}).get("kind") == "transcription"


def candidate(db, work, identifier):
    row = owned(db, work.account_id, AudioTask, identifier)
    if is_transcript(work) or row.work_id != work.id or not row.object_key or row.status != "completed":
        raise HTTPException(404, "素材不存在或尚未保存")
    return row


def task_view(row):
    result = {"task_id": str(row.id), "work_id": str(row.work_id), "status": row.status,
              "error": row.error, "created_at": row.created_at.isoformat(), "request": row.request,
              "view_url": f"/audio/works/{row.work_id}", "credits": row.receipt.get("credits"),
              "updated_at": row.updated_at.isoformat(), "terminal": row.status in {
                  "completed", "cancelled", "failed", "save_failed", "uncertain"}}
    if row.request.get("capability") in {"voice_cloning", "voice_design", "speech_synthesis"}:
        result["studio_url"] = f"/audio-studio?task={row.id}"
    if "dialogue" in row.request:
        result["studio_url"] = f"/audio-studio?work={row.work_id}"
        result["request"] = {**row.request, "dialogue": {
            k: v for k, v in row.request["dialogue"].items() if k in {"cast", "roles"}}}
    if row.object_key:
        result.update(size_bytes=row.size_bytes, content_type=row.content_type,
                      download_url=f"/audio/tasks/{row.id}/content")
        if row.request.get("capability") == "speech_recognition":
            result["source_url"] = result.pop("download_url")
            result["studio_url"] = f"/audio-studio?work={row.work_id}"
    if row.receipt.get("resource"):
        result["resource"] = row.receipt["resource"]
    return result


def summary(work):
    segments = list(work.segments.values())
    return {"work_id": str(work.id), "title": work.title, "version": work.version,
            "kind": "transcription" if is_transcript(work) else "script",
            "segment_count": len(segments), "has_roles": any(s.get("role") for s in segments),
            "adopted_count": sum(bool(s.get("candidate_id")) for s in segments),
            "studio_url": f"/audio-studio?work={work.id}",
            "updated_at": work.updated_at.isoformat()}


def detail(db, uid, identifier):
    work = owned(db, uid, AudioWork, identifier)
    rows = db.scalars(select(AudioTask).where(AudioTask.account_id == uid, AudioTask.work_id == work.id)
                      .order_by(AudioTask.created_at, AudioTask.id))
    return {**summary(work), "segments": work.segments, "tasks": [task_view(row) for row in rows]}


def history(db, uid, offset):
    rows = db.scalars(select(AudioWork).where(AudioWork.account_id == uid)
                      .order_by(AudioWork.updated_at.desc(), AudioWork.id).offset(offset).limit(31)).all()
    complete = set(db.scalars(select(AudioTask.work_id).where(
        AudioTask.account_id == uid, AudioTask.work_id.in_([w.id for w in rows[:30]]),
        AudioTask.status == "completed", AudioTask.request["whole_script"].as_boolean().is_(True))))
    return {"items": [{**summary(row), "has_recording": row.id in complete} for row in rows[:30]],
            "next_offset": offset + 30 if len(rows) > 30 else None}


def revise(work, segment, text, selected, actor, **fields):
    if is_transcript(work):
        raise HTTPException(409, "转写记录不能作为配音文稿修改")
    previous = work.segments.get(segment, {})
    history = previous.get("history", [])
    if previous:
        history = [*history, {k: v for k, v in previous.items() if k != "history"}]
    work.version += 1
    work.segments = {**work.segments, segment: {**previous, **fields, "version": work.version, "text": text,
        "candidate_id": str(selected) if selected else None, "actor": actor, "history": history}}


def save_script(db, uid, payload, actor="user"):
    """按稳定片段编号更新文稿；未提交的片段及其候选保持原样。"""
    if len({line.segment for line in payload.lines}) != len(payload.lines):
        raise HTTPException(422, "片段编号重复")
    if payload.work_id:
        work = owned(db, uid, AudioWork, payload.work_id, lock=True)
        if work.version != payload.version:
            raise HTTPException(409, "作品已变化，请重新读取")
    else:
        work = AudioWork(id=uuid4(), account_id=uid, version=1, segments={},
                         title=payload.lines[0].text[:42] or "语音文稿")
        db.add(work)
    for line in payload.lines:
        current = work.segments.get(line.segment, {})
        fields = line.model_dump(mode="json", exclude={"segment", "text"}, exclude_unset=bool(current))
        fields["position"] = current.get("position", len(work.segments))
        if current.get("text") != line.text or any(current.get(k) != v for k, v in fields.items()):
            revise(work, line.segment, line.text, current.get("candidate_id"), actor, **fields)
    db.commit()
    return detail(db, uid, work.id)


def edit(db, uid, payload, actor="user"):
    work = owned(db, uid, AudioWork, payload.work_id, lock=True)
    if work.version != payload.version:
        raise HTTPException(409, "作品已变化，请重新读取")
    current = work.segments.get(payload.segment, {})
    selected = current.get("candidate_id")
    if payload.undo:
        if payload.candidate_id or "previous_choice" not in current:
            raise HTTPException(409, "没有可撤销的采用操作")
        selected = current["previous_choice"]
    elif payload.candidate_id:
        row = candidate(db, work, payload.candidate_id)
        if row.request.get("whole_script") or row.request["segment"] != payload.segment:
            raise HTTPException(422, "候选不属于这个片段")
        selected = row.id
    revise(work, payload.segment, current["text"] if payload.undo else payload.text, selected, actor)
    if payload.undo:
        work.segments[payload.segment].pop("previous_choice")
    elif payload.candidate_id:
        work.segments[payload.segment]["previous_choice"] = current.get("candidate_id")
    db.commit()
    return detail(db, uid, payload.work_id)


def remove(db, uid, identifier, version):
    lock_workspace(db, uid)
    work = owned(db, uid, AudioWork, identifier, lock=True)
    if work.version != version:
        raise HTTPException(409, "作品已变化，请重新读取")
    rows = db.scalars(select(AudioTask).where(AudioTask.work_id == identifier).with_for_update()).all()
    if any(row.status not in {"completed", "cancelled", "failed", "save_failed"}
           and not (row.status == "uncertain" and row.receipt.get("reservation_released")) for row in rows):
        raise HTTPException(409, "作品仍有任务未结束，请先取消或核对结果")
    keys = {row.object_key for row in rows if row.object_key}
    # 声音与设计任务共用不可变样音，删除作品时保留仍在使用的对象。
    keys.difference_update(db.scalars(select(AudioVoice.object_key).where(
        AudioVoice.account_id == uid, AudioVoice.object_key.in_(keys))))
    for row in rows:
        # 保留请求摘要，避免删除后迟到的请求再次扣费。
        row.work_id, row.object_key, row.size_bytes = None, None, 0
        row.request, row.receipt, row.status, row.error = {}, {}, "deleted", None
    db.flush()
    business.release(db, uid, "audio", keys)
    db.delete(work)
    db.commit()
    business.cleanup(db, keys)
    return {"deleted": True}
