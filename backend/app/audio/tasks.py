"""音频任务准入、交付和恢复。只有新领取的生成任务允许调用上游。"""
from dataclasses import replace
from datetime import timedelta
import hashlib
import json
import logging
from typing import Literal, Protocol
from uuid import UUID, uuid4

from fastapi import HTTPException
from pydantic import Field, model_validator
from sqlalchemy import select

from app.billing.audio import release_audio_reservation, reserve_audio, settle_audio
from app.files import business, cache, shared, workspace
from app.files.integrity import object_fingerprint
from app.files.quotas import check_capacity, lock_workspace
from app.identity.auth import Access, aware, now
from app.infra import storage
from app.infra.db import SessionLocal
from app.model_catalog.audio import AudioCapability
from app.model_catalog.providers import lock_model_admission
from app.model_catalog.routing import resolve_candidates
from app.models import AudioTask, AudioWork, User
from . import dialogue, records, speech, voices, transcription
from .errors import Expired, Rejected
from .records import Input, Line, candidate, owned, revise, task_view

logger = logging.getLogger(__name__)


class Adapter(Protocol):
    """各能力校验输入；临时交付数据仅以加密回执保存至交付完成。"""
    def validate(self, route, request) -> dict | None: ...
    def generate(self, route, task_id, request, references) -> tuple[str, dict]: ...
    def lookup(self, route, task_id) -> tuple[str, dict]: ...
    def fetch(self, route, result_id) -> tuple[bytes, str]: ...


adapters: dict[tuple[str, str], Adapter] = {}


class Submit(Input):
    operation: Literal["draft", "import", "generate", "save"]
    work_id: UUID | None = None
    title: str = Field(default="音频作品", min_length=1, max_length=120)
    segment: str = Field(default="1", min_length=1, max_length=80)
    text: str = Field(default="", max_length=50000)
    version: int | None = Field(default=None, ge=1)
    replace: bool = False
    whole_script: bool = False
    resource_id: UUID | None = None
    upload_id: UUID | None = None
    candidate_id: UUID | None = None
    model_id: UUID | None = None
    capability: AudioCapability | None = None
    parameters: dict = Field(default_factory=dict)
    references: list[UUID] = Field(default_factory=list, max_length=100)

    @model_validator(mode="after")
    def validate_source(self):
        if (self.upload_id and self.capability != transcription.ASR
                or self.capability == transcription.ASR and self.operation != "generate"):
            raise ValueError("仅转写可使用录音直传")
        if self.whole_script and not (self.work_id and self.operation == "generate"
                                     and self.capability == voices.SPEAK and not self.replace):
            raise ValueError("整篇朗读仅用于已有文稿")
        if self.operation == "draft" and self.work_id:
            raise ValueError("修改已有作品请使用片段编辑")
        if self.work_id and not self.version:
            raise ValueError("继续编辑须提供作品版本")
        if self.operation == "generate" and not (self.model_id and self.capability):
            raise ValueError("请选择模型及能力")
        if self.operation == "import" and not self.resource_id:
            raise ValueError("请选择音频资源")
        if self.operation == "save" and not (self.work_id and self.candidate_id):
            raise ValueError("请选择要另存的候选")
        if len(json.dumps(self.parameters, ensure_ascii=False, allow_nan=False)) > 50000:
            raise ValueError("参数过长")
        return self


def dispatch(identifier):
    from app.tasks import process_audio_task
    try:
        process_audio_task.delay(str(identifier))
    except Exception:
        logger.warning("音频任务等待重新派发：%s", identifier)


def upstream_identity(route):
    """仅记录原单所属的线路和上游身份，不保存凭据。"""
    fields = [str(route.mapping_id), str(route.connection_id), route.platform, route.api_protocol,
              route.base_url.rstrip("/"), route.provider_model]
    return hashlib.sha256(json.dumps(fields).encode()).hexdigest()


def provider(db, uid, request, binding=None, *, recovering=False):
    route = resolve_candidates(db, account_id=uid, model_id=UUID(request["model_id"]),
        capability=request["capability"], preferred_mapping_id=UUID(binding["mapping_id"]) if binding else None)[0]
    adapter = adapters.get((route.api_protocol, route.capability))
    if binding:
        same_version = (route.mapping_version == binding["mapping_version"]
                        and route.connection_version == binding["connection_version"])
        if upstream_identity(route) != binding["upstream"] or not (recovering or same_version):
            raise HTTPException(409, "音频线路已变更")
    if not adapter and speech.supports(route):
        adapter = speech.adapter
        if route.provider_model == dialogue.MODEL:
            route = replace(route, timeout_seconds=max(dialogue.MIN_TIMEOUT, route.timeout_seconds))
    if not adapter and transcription.supports(route):
        adapter = transcription
    if not adapter:
        raise HTTPException(409, "音频服务尚未接通或线路已变更")
    return adapter, route


def reference_assets(db, work, identifiers):
    """先按实际引用次数累计大小，通过后才能下载或冻结额度。"""
    assets = [candidate(db, work, UUID(ref)) for ref in identifiers]
    if sum(asset.size_bytes for asset in assets) > workspace.MAX_BYTES:
        raise HTTPException(422, "参考音频总大小不能超过 200 MiB")
    return assets


def submit(db, access, payload, key, *, conversation=None, retry_of=None):
    uid = access.user_id
    request = payload.model_dump(mode="json")
    if not payload.upload_id:
        request.pop("upload_id")
    if not payload.whole_script:
        request.pop("whole_script")
    request.update(actor="agent" if conversation else "user", conversation_id=str(conversation) if conversation else None)
    if retry_of:
        request["retry_of"] = str(retry_of)
    digest = hashlib.sha256(json.dumps(request, sort_keys=True).encode()).hexdigest()
    lock_workspace(db, uid)
    existing = db.scalar(select(AudioTask).where(AudioTask.account_id == uid, AudioTask.request_key == key))
    if existing:
        if existing.digest != digest or not existing.work_id:
            raise HTTPException(409, "请求标识已使用")
        return task_view(existing)
    if payload.work_id:
        work = owned(db, uid, AudioWork, payload.work_id, lock=True)
        if not retry_of and (records.is_transcript(work) or payload.capability == transcription.ASR):
            raise HTTPException(409, "请为转写新建作品")
        if retry_of:
            # 其他段落完成后作品版本会变化；重试只校验原段，避免覆盖新稿。
            prior = owned(db, uid, AudioTask, retry_of)
            if prior.request["segment_version"] != work.segments.get(payload.segment, {}).get("version"):
                raise HTTPException(409, "原片段已修改，请按新稿生成")
        elif work.version != payload.version:
            raise HTTPException(409, "请重新读取作品版本")
    else:
        work = AudioWork(id=uuid4(), account_id=uid, title=payload.title, segments={}, version=1)
    current = work.segments.get(payload.segment, {})
    if payload.whole_script:
        rows = sorted(work.segments.values(), key=lambda row: row.get("position", 0))
        if len(rows) < 2 or payload.text != "\n".join(row["text"] for row in rows):
            raise HTTPException(409, "文稿已变化，请按最新内容生成")
    request.update(segment_version=current.get("version"), version=work.version)
    identifier, receipt = uuid4(), {}
    if payload.operation == "draft":
        revise(work, payload.segment, payload.text, None, request["actor"])
    elif payload.operation == "import":
        resource = workspace.owned(db, access, uid, payload.resource_id, fresh=True)
        version = workspace._current_file_version(db, resource, fresh=True)
        if not version.content_type.startswith("audio/") or not 0 < version.size_bytes <= workspace.MAX_BYTES:
            raise HTTPException(422, "请选择不超过 200 MiB 的音频文件")
        request["source"] = workspace.read_file(resource)
    elif payload.operation == "save":
        candidate(db, work, payload.candidate_id)
    else:
        lock_model_admission(db)
        reference_assets(db, work, request["references"])
        adapter, route = provider(db, uid, request)
        if adapter is speech.adapter and route.provider_model == dialogue.MODEL:
            dialogue.prepare(db, uid, route, request, work)
            if retry_of and prior.request.get("dialogue") != request["dialogue"]:
                raise HTTPException(409, "对白或配声已修改，请按新稿生成")
        elif adapter is speech.adapter:
            previous = speech.prepare(db, uid, route, request, receipt, identifier)
            if previous:
                return task_view(previous)
        estimate = adapter.validate(route, request)
        snapshot = reserve_audio(db, uid, uid, identifier, payload.model_id, payload.capability, estimate)
        if "dialogue" in request and not snapshot.context["prices"].keys() <= dialogue.METERS:
            raise HTTPException(409, "对白计量配置不匹配")
        if adapter is transcription and not snapshot.context["prices"].keys() <= transcription.METERS:
            raise HTTPException(409, "转写计量配置不匹配")
        if adapter is speech.adapter or adapter is transcription:
            receipt["meters"] = list(snapshot.context["prices"])
        price = next(iter(snapshot.context["prices"].values()))
        if str(route.mapping_id) != price["mapping_id"]:
            raise HTTPException(409, "线路已变化，请重试")
        receipt["binding"] = {k: price[k] for k in ("mapping_id", "mapping_version", "connection_id", "connection_version")}
        receipt["binding"]["upstream"] = upstream_identity(route)
        receipt["timeout"] = route.timeout_seconds
        if not payload.work_id and payload.replace and payload.capability == voices.SPEAK:
            # 首次配音和文稿一起入库，失败后仍能按原参数重试。
            options = request["parameters"]
            line = Line(segment=payload.segment, text=payload.text, model_id=payload.model_id,
                        **{k: options[k] for k in ("voice_id", "rate", "pitch") if k in options})
            revise(work, line.segment, line.text, None, request["actor"], position=0,
                   **line.model_dump(mode="json", exclude={"segment", "text"}))
            request.update(segment_version=work.version, version=work.version)
    if not payload.work_id:
        db.add(work)
        db.flush()
    row = AudioTask(id=identifier, work_id=work.id, account_id=uid, request_key=key, digest=digest,
                    request=request, status="completed" if payload.operation == "draft" else "queued", receipt=receipt)
    if payload.capability == transcription.ASR:
        file = prior if retry_of else transcription.capture(db, access, payload)
        row.object_key, row.size_bytes, row.content_type = file.object_key, file.size_bytes, file.content_type
        work.segments = {"transcript": {"kind": "transcription", "lines": [], "names": {}, "text": "",
                                        "version": work.version}}
        request.update(segment="transcript", segment_version=work.version)
    db.add(row)
    work.updated_at = now()
    db.commit()
    if payload.operation != "draft":
        dispatch(identifier)
    return task_view(row)


def load_asset(db, row):
    return business.read(db, row.account_id, "audio", row.object_key, limit=workspace.MAX_BYTES)


def read_source(db, access, request):
    source = request["source"]
    resource, version = workspace.resolve_input(db, access, source)
    if workspace.read_file(resource)["revision"] != source["revision"]:
        raise HTTPException(409, "原文件已变化，请重新导入")
    data = cache.read_bytes(db, access, resource, version)
    if (source["sha256"] and hashlib.sha256(data).hexdigest() != source["sha256"]
            or workspace.read_file(resource)["revision"] != source["revision"]):
        raise HTTPException(409, "原文件已变化，请重新导入")
    return data, source["content_type"]


def export_resource(db, access, path, data, mime, uploaded):
    """上传后进程中断时，只接回同账号、同任务路径且内容一致的对象。"""
    store = shared.backend(db)
    key = shared.object_key(access.user_id, path)
    metadata = store.head(key) if store is not None else None
    if metadata is None:
        return workspace.stage_generated_file(db, access, path, data, mime, uploaded=uploaded)
    digest = hashlib.sha256(data).hexdigest()
    if (str(metadata.get("Type")).lower() == "symlink"
            or metadata.get("Content-Length") != len(data)
            or object_fingerprint(store, key) != (len(data), digest)
            or store.head(key) != metadata):
        raise HTTPException(409, "另存目标已变化")
    check_capacity(db, access.user_id, len(data), exclude_key=key)
    return shared.index_file(db, access, path, size=len(data), content_type=mime, digest=digest)


def save(db, row):
    uid, request, identifier = row.account_id, row.request, row.id
    access = Access(uid, "")
    if db.get(User, uid).is_suspended:
        raise HTTPException(403, "账号已停用")
    work = owned(db, uid, AudioWork, row.work_id)
    if request["operation"] == "import":
        data, mime = read_source(db, access, request)
    elif request["operation"] == "save":
        source = candidate(db, work, UUID(request["candidate_id"]))
        data, mime = load_asset(db, source), source.content_type
    else:
        adapter, route = provider(db, uid, request, row.receipt["binding"], recovering=True)
        data, mime = adapter.fetch(route, row.receipt["result_id"])
    if not data or len(data) > workspace.MAX_BYTES or not mime.startswith("audio/"):
        raise HTTPException(422, "音频结果无效或过大")
    lock_workspace(db, uid)
    work = owned(db, uid, AudioWork, work.id, lock=True)
    row = owned(db, uid, AudioTask, identifier, lock=True)
    if row.status != "saving":
        return
    uploaded = []
    try:
        if request["operation"] == "save":
            from mimetypes import guess_extension
            suffix = guess_extension(mime) or ".audio"
            resource = export_resource(db, access, f"audio/{identifier}{suffix}", data, mime, uploaded)
            row.receipt = {**row.receipt, "resource": resource}
        else:
            file = business.put(db, uid, "audio", data, mime)
            row.object_key, row.size_bytes, row.content_type = file.object_key, file.size_bytes, file.content_type
            row.receipt = {**row.receipt, "sha256": file.content_hash}
            current = work.segments.get(request["segment"])
            if request.get("whole_script"):
                # 整篇录音跟随任务保留，不能作为某一段采用或新增一段。
                work.version += 1
            elif current is None or request["replace"] and current["version"] == request["segment_version"]:
                revise(work, request["segment"], request["text"], identifier, request["actor"])
            else:
                # 新候选改变作品，但没有改动当前片段的文稿和采用版本。
                work.version += 1
        work.updated_at = now()
        if row.receipt.get("binding") and request["capability"] in (voices.DESIGN, voices.SPEAK):
            row.receipt = {k: v for k, v in row.receipt.items() if k != "result_id"}
        row.status, row.error = "completed", None
        db.flush()
    except Exception:
        for key in uploaded:
            storage.delete_object(key)
        raise
    db.commit()


def run(identifier, factory=None):
    """先持久化调用状态，再请求上游；保存和查单均不重发生成。"""
    identifier = UUID(str(identifier))
    with (factory or SessionLocal)() as db:
        row = db.get(AudioTask, identifier, with_for_update=True)
        if not row or row.status not in {"queued", "checking", "saving"}:
            return
        uid, request = row.account_id, row.request
        checking = row.status == "checking"
        generating = request["operation"] == "generate"
        if row.status != "saving":
            row.status = "running" if generating else "saving"
            db.commit()
            sent = checking
            if generating:
                try:
                    user = db.get(User, uid)
                    if not user or user.is_suspended:
                        raise HTTPException(403, "账号已停用")
                    adapter, route = provider(db, uid, request, row.receipt["binding"], recovering=checking)
                    if adapter is transcription:
                        if checking:
                            result_id, usage = transcription.lookup(route, row.receipt)
                        else:
                            url = transcription.signed_url(db, row)
                            db.commit()
                            sent = True
                            remote = transcription.start(route, url, request["parameters"])
                            row = owned(db, uid, AudioTask, identifier, lock=True)
                            row.receipt = {**row.receipt, "remote_task": remote}
                            result_id = None
                        if result_id is None:
                            row.status = "checking"
                            db.commit()
                            from app.tasks import process_audio_task
                            process_audio_task.apply_async(args=[str(identifier)], countdown=8)
                            return
                    elif checking:
                        result_id, usage = adapter.lookup(route, row.receipt if adapter is speech.adapter else identifier)
                    else:
                        work = owned(db, uid, AudioWork, row.work_id)
                        assets = reference_assets(db, work, request["references"])
                        references = [load_asset(db, asset) for asset in assets]
                        source = None
                        if "dialogue" in request:
                            source = dialogue.content(db, uid, request["dialogue"])
                        elif row.receipt.get("origin") or row.receipt.get("instant"):
                            voice = voices.get(db, uid, request["parameters"]["voice_id"])
                            source = (voice.content_type, voice.settings["transcript"], business.read(
                                db, uid, "audio", voice.object_key, limit=voices.MAX_SAMPLE))
                        db.commit()
                        sent = True
                        if adapter is speech.adapter:
                            result_id, usage = adapter.execute(route, identifier, request, row.receipt, source)
                            if request["capability"] == voices.CLONE:
                                row = owned(db, uid, AudioTask, identifier, lock=True)
                                row.receipt = {**row.receipt, "registered": result_id["remote"]}
                                db.commit()
                                result_id, usage = adapter.lookup(route, row.receipt)
                        else:
                            result_id, usage = adapter.generate(route, identifier, request, references)
                    row = owned(db, uid, AudioTask, identifier, lock=True)
                    if row.status not in {"running", "uncertain"}:
                        return
                    credits = settle_audio(db, uid, identifier, usage)
                    if adapter is transcription:
                        work = owned(db, uid, AudioWork, row.work_id, lock=True)
                        work.version += 1
                        work.segments = {"transcript": {**work.segments["transcript"], "version": work.version,
                                                        "lines": result_id}}
                        row.receipt = {**row.receipt, "credits": str(credits)}
                        row.status, row.error = "completed", None
                        db.commit()
                        return
                    if adapter is speech.adapter:
                        if request["capability"] == voices.CLONE:
                            voices.bind(db, row, result_id["remote"])
                            row.receipt = {**row.receipt, "credits": str(credits)}
                            row.status, row.error = "completed", None
                            db.commit()
                            return
                        if request["capability"] == voices.DESIGN:
                            row.receipt = {**row.receipt, "remote": result_id["remote"]}
                        result_id = speech.freeze(result_id)
                    row.receipt = {**row.receipt, "result_id": result_id, "credits": str(credits)}
                    row.status, row.error = "saving", None
                    db.commit()
                except Exception as exc:
                    db.rollback()
                    row = owned(db, uid, AudioTask, identifier, lock=True)
                    if row.status != "running":
                        return
                    if not sent or ((not checking or request["capability"] == transcription.ASR) and isinstance(exc, Rejected)):
                        settle_audio(db, uid, identifier, {})
                        row.status, row.error = "failed", str(exc) if isinstance(exc, Rejected) and str(exc) else "未生成，可重新提交"
                        if isinstance(exc, Expired):
                            voices.invalidate(db, row)
                    elif "dialogue" in request:
                        missing_dialogue(db, row)
                        logger.warning("对白未收到可交付结果：%s %s", identifier, type(exc).__name__)
                    else:
                        row.status, row.error = "uncertain", "生成结果待核对，重试仅查询原请求"
                        if request["capability"] == transcription.ASR:
                            row.error = "转写状态待核对，仅查询原任务" if row.receipt.get("remote_task") else "未收到转写任务号，请联系管理员核对"
                    db.commit()
                    return
        db.commit()
        try:
            save(db, row)
        except Exception as exc:
            db.rollback()
            row = db.get(AudioTask, identifier, with_for_update=True)
            if row and row.status == "saving":
                row.status = "save_failed"
                if isinstance(exc, HTTPException) and exc.status_code == 413:
                    row.error = "存储空间不足"
                elif row.request["operation"] == "generate":
                    row.error = "音频已生成，保存失败。重试只会重新保存，不会再次生成。"
                else:
                    row.error = "保存未完成，请重试"
                db.commit()
                logger.warning("音频交付失败：%s %s", identifier, type(exc).__name__)


def missing_dialogue(db, row):
    release_audio_reservation(db, row.account_id, row.id)
    row.status, row.error = "uncertain", dialogue.NO_RESULT
    row.receipt = {**row.receipt, "reservation_released": True}


def recover(factory=None, *, stale_only=False):
    with (factory or SessionLocal)() as db:
        pending = []
        # 旧版同步对白没有可查询的上游任务号，一并解除遗留预占。
        legacy = ((AudioTask.status == "uncertain")
                  & AudioTask.request["dialogue"]["prompt"].as_string().is_not(None)
                  & AudioTask.receipt["reservation_released"].as_boolean().is_(None))
        stmt = select(AudioTask).where(AudioTask.status.in_(("queued", "checking", "saving", "running")) | legacy)
        if stale_only:
            stmt = stmt.where(AudioTask.updated_at < now() - timedelta(minutes=5))
        for row in db.scalars(stmt.with_for_update(skip_locked=True)):
            if row.status == "uncertain" or (row.status == "checking" and "dialogue" in row.request):
                missing_dialogue(db, row)
            elif row.status != "running":
                pending.append(row.id)
                row.updated_at = now()
            elif aware(row.updated_at) < now() - timedelta(seconds=row.receipt["timeout"] + 300):
                if "dialogue" in row.request:
                    missing_dialogue(db, row)
                else:
                    row.status, row.error = "uncertain", "生成结果待核对，重试仅查询原请求"
        db.commit()
    for identifier in pending:
        dispatch(identifier)


class Control(Input):
    task_id: UUID
    action: Literal["cancel", "retry"]


def control(db, access, payload, *, conversation=None):
    uid = access.user_id
    row = owned(db, uid, AudioTask, payload.task_id, lock=True)
    if payload.action == "cancel":
        if row.status == "cancelled":
            return task_view(row)
        if row.status != "queued" and not (row.status == "saving" and row.request["operation"] != "generate"):
            raise HTTPException(409, "任务已提交或已结束，无法撤销")
        if row.request["operation"] == "generate":
            settle_audio(db, uid, row.id, {})
        row.status = "cancelled"
    elif row.status == "failed":
        # 已明确未计费的失败才允许另开请求；重复点击复用同一重试。
        request = {k: v for k, v in row.request.items() if k in Submit.model_fields}
        request["work_id"] = row.work_id
        retry_key = f"retry:{row.id}"
        db.commit()
        return submit(db, access, Submit.model_validate(request), retry_key,
                      conversation=conversation, retry_of=payload.task_id)
    elif row.status in {"uncertain", "save_failed"}:
        if row.status == "uncertain" and "dialogue" in row.request:
            raise HTTPException(409, dialogue.NO_RESULT)
        row.status = "checking" if row.status == "uncertain" else "saving"
        row.error = None
    elif row.status != "queued":
        raise HTTPException(409, "当前任务不可重试")
    db.commit()
    if payload.action == "retry":
        dispatch(payload.task_id)
    return task_view(row)
