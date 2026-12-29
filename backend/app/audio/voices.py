"""账号声音库：录音授权、样音、兼容性与模型映射。"""
import hashlib
import io
from typing import Literal
from uuid import UUID, uuid4

from fastapi import HTTPException
from pydantic import Field
from sqlalchemy import select

from app.files import workspace
from app.files.quotas import lock_workspace, check_capacity
from app.identity.auth import now
from app.infra import storage
from app.model_catalog.routing import public_models, resolve_candidates
from app.models import AudioTask, AudioVoice
from .records import Input, owned

PRESETS = {"lingxin": ("龙安灵心", "longanlingxin_v3.1"), "huan": ("龙安欢", "longanhuan_v3.1"),
           "fengyue": ("龙安风悦", "longanfengyue_v3.1")}
SPEAK, CLONE, DESIGN = "speech_synthesis", "voice_cloning", "voice_design"
MAX_SAMPLE = 10 * 1024 * 1024


class Settings(Input):
    rate: float = Field(default=1, ge=0.5, le=2)
    pitch: float = Field(default=1, ge=0.5, le=2)


class Change(Settings):
    action: Literal["reference", "save_design", "favorite", "copy", "rename"]
    voice_id: str | None = None
    name: str = Field(default="", max_length=80)
    resource_id: UUID | None = None
    revision: str | None = None
    task_id: UUID | None = None
    authorized: bool = False
    transcript: str = Field(default="", max_length=2000)
    favorite: bool = True


def get(db, uid, key):
    row = db.scalar(select(AudioVoice).where(AudioVoice.account_id == uid, AudioVoice.voice_key == key)
                    .execution_options(populate_existing=True))
    if row:
        return row
    if key in PRESETS:
        return AudioVoice(account_id=uid, voice_key=key, name=PRESETS[key][0], kind="preset",
                          settings={"preset": key}, bindings={}, favorite=False)
    raise HTTPException(404, "声音不存在")


def sample(row):
    with storage.download_fileobj(row.object_key) as stream:
        data = stream.read(row.size_bytes + 1)
    if hashlib.sha256(data).hexdigest() != row.content_hash:
        raise HTTPException(409, "录音已变化")
    return data


def change(db, access, value, *, agent=False):
    from .tasks import read_source
    uid = access.user_id
    lock_workspace(db, uid)
    if value.action != "favorite" and not value.name:
        raise HTTPException(422, "请为声音命名")
    if value.action in ("favorite", "rename"):
        row = get(db, uid, value.voice_id)
        if value.action == "favorite":
            row.favorite = value.favorite
        else:
            row.name = value.name
        db.add(row)
        db.commit()
        return {"voice_id": row.voice_key}
    key = str(uuid4())
    data, mime = None, None
    row = AudioVoice(account_id=uid, voice_key=key, name=value.name, bindings={})
    if value.action == "reference":
        if agent or not value.authorized:
            raise HTTPException(403, "请由本人确认拥有这段录音的声音复刻授权")
        file = workspace.owned(db, access, uid, value.resource_id, fresh=True)
        if file.content_type not in {"audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/mp3"} or not 0 < file.size_bytes <= MAX_SAMPLE:
            raise HTTPException(422, "请选择不超过 10 MiB 的 WAV、MP3 或 M4A 录音")
        source = workspace.read_file(file)
        if not value.revision or source["revision"] != value.revision:
            raise HTTPException(409, "录音已变化，请重新选择并确认授权")
        data, mime = read_source(db, access, {"source": source})
        lock_workspace(db, uid)
        row.kind = "clone"
        row.settings = {"authorized_at": now().isoformat(), "transcript": value.transcript,
                        "source": str(file.id), "revision": value.revision, "origin": key}
    elif value.action == "save_design":
        task = owned(db, uid, AudioTask, value.task_id)
        if task.status != "completed" or task.request.get("capability") != DESIGN or not task.receipt.get("remote"):
            raise HTTPException(409, "请先生成设计样音")
        row.object_key, row.size_bytes = task.object_key, task.size_bytes
        row.content_hash, row.content_type = task.receipt["sha256"], task.content_type
        row.kind = "design"
        row.settings = {"description": task.request["parameters"]["description"], "task_id": str(task.id)}
        row.bindings = {task.receipt["binding"]["upstream"]: task.receipt["remote"]}
    else:
        original = get(db, uid, value.voice_id)
        row.kind, row.settings, row.bindings = original.kind, original.settings, original.bindings
        if original.object_key:
            row.object_key, row.size_bytes = original.object_key, original.size_bytes
            row.content_hash, row.content_type = original.content_hash, original.content_type
    row.settings = {**row.settings, "rate": value.rate, "pitch": value.pitch}
    if data:
        digest = hashlib.sha256(data).hexdigest()
        existing = db.scalar(select(AudioVoice).where(
            AudioVoice.account_id == uid, AudioVoice.content_hash == digest,
            AudioVoice.object_key.is_not(None)))
        if existing:
            row.object_key, row.size_bytes = existing.object_key, len(data)
            row.content_hash, row.content_type = digest, mime
            data = None
    if data:
        check_capacity(db, uid, len(data))
        row.object_key = f"accounts/{uid}/voices/{key}"
        row.size_bytes, row.content_type, row.content_hash = len(data), mime, digest
        storage.upload_fileobj(io.BytesIO(data), row.object_key, mime)
    db.add(row)
    try:
        db.commit()
    except Exception:
        db.rollback()
        if data and not db.scalar(select(AudioVoice.id).where(AudioVoice.voice_key == key)):
            storage.delete_object(f"accounts/{uid}/voices/{key}")
        raise
    return {"voice_id": key}


def bind(db, task, remote):
    binding = task.receipt["binding"]["upstream"]
    rows = db.scalars(select(AudioVoice).where(AudioVoice.account_id == task.account_id,
        AudioVoice.settings["origin"].as_string() == task.receipt["origin"]).order_by(AudioVoice.id)
        .with_for_update().execution_options(populate_existing=True))
    for row in rows:
        row.bindings = {**row.bindings, binding: remote}
        row.settings = {**row.settings, "pending": {k: v for k, v in row.settings.get("pending", {}).items() if k != binding}}


def invalidate(db, task):
    binding = task.receipt["binding"]["upstream"]
    for row in db.scalars(select(AudioVoice).where(AudioVoice.account_id == task.account_id)
                          .order_by(AudioVoice.id).with_for_update().execution_options(populate_existing=True)):
        if row.bindings.get(binding) == task.receipt.get("remote") and binding in row.bindings:
            row.bindings = {k: v for k, v in row.bindings.items() if k != binding}


def library(db, uid):
    from .speech import supports, mode
    models, routes = [], {}
    for item in public_models(db, uid, capabilities=(SPEAK, CLONE, DESIGN))["models"]:
        mid = item["id"]
        available = {}
        for cap in item["capabilities"]:
            route = resolve_candidates(db, account_id=uid, model_id=UUID(mid), capability=cap)[0]
            if supports(route):
                available[cap] = route
        if SPEAK not in available:
            continue
        from .tasks import upstream_identity
        available = {k: v for k, v in available.items() if upstream_identity(v) == upstream_identity(available[SPEAK])}
        routes[mid] = available
        models.append({"id": mid, "name": item["name"], "prices": {k: item["prices"][k] for k in available},
                       "design": DESIGN in available, "instant": available[SPEAK].api_protocol == "siliconflow_audio"})
    rows = {v.voice_key: v for v in db.scalars(select(AudioVoice).where(AudioVoice.account_id == uid))}
    for key in PRESETS:
        if key not in rows:
            rows[key] = get(db, uid, key)
    voices = []
    for key, row in rows.items():
        modes = {mid: mode(row, available[SPEAK]) for mid, available in routes.items()}
        modes = {mid: m for mid, m in modes.items() if m and (m != "register" or CLONE in routes[mid])}
        if key in PRESETS and not modes:
            continue
        voices.append({"voice_id": key, "name": row.name, "kind": row.kind, "favorite": row.favorite,
                       "rate": row.settings.get("rate", 1), "pitch": row.settings.get("pitch", 1),
                       "description": row.settings.get("description"), "models": modes,
                       "sample": f"/audio/voices/{key}/sample" if row.object_key else None})
    return {"voices": voices, "models": models}
