"""百炼录音文件转写。只持久化任务号和文字稿，不保存临时签名地址。"""
import re
from pathlib import PurePosixPath
from uuid import UUID

import httpx
from fastapi import HTTPException
from pydantic import Field

from app.files import business, operations, uploads, workspace
from app.infra.oss_storage import OssStorage
from app.model_catalog.routing import public_models, resolve_candidates
from app.models import AudioWork
from . import records, speech
from .errors import Rejected

ASR = "speech_recognition"
FORMATS = {".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4",
           ".aac": "audio/aac", ".flac": "audio/flac", ".ogg": "audio/ogg", ".opus": "audio/opus"}
METERS = {"input:ms", "call:requests"}


def supports(route):
    return (route.capability == ASR and route.api_protocol == "bailian_audio"
            and route.provider_model == "fun-asr"
            and {s["key"] for s in route.sale_quote["specs"]} <= METERS)


def config(db, uid):
    for item in public_models(db, uid, capabilities=(ASR,))["models"]:
        route = resolve_candidates(db, account_id=uid, model_id=UUID(item["id"]), capability=ASR)[0]
        if supports(route) and isinstance(operations.storage(db), OssStorage):
            return {"model_id": item["id"], "price": item["prices"].get(ASR)}
    return {"model_id": None}


def validate(route, request):
    options = request["parameters"]
    if (options.keys() - {"diarization_enabled"} or type(options.get("diarization_enabled", False)) is not bool
            or bool(request["resource_id"]) == bool(request.get("upload_id")) or request["references"]
            or request["text"] or request["replace"] or request["candidate_id"]):
        raise HTTPException(422, "请选择一份录音，可选区分说话人")


def capture(db, access, payload):
    store = operations.storage(db)
    if not isinstance(store, OssStorage):
        raise HTTPException(409, "音频转写需要 OSS 存储")
    upload = etag = None
    if payload.upload_id:
        upload = uploads.owned(db, access, payload.upload_id)
        if upload.state != "sealed" or upload.source != "audio_transcription":
            raise HTTPException(409, "请重新上传录音")
        path, size, key = upload.path, upload.size_bytes, upload.object_key
    else:
        resource = workspace.owned(db, access, access.user_id, payload.resource_id, fresh=True)
        version = workspace._current_file_version(db, resource, fresh=True)
        path, size, key = resource.path, version.size_bytes, version.storage_key
        etag = resource.live_etag
    if not 0 < size <= 2 * 1024**3:
        raise HTTPException(413, "请选择非空且不超过 2 GB 的录音")
    mime = FORMATS.get(PurePosixPath(path).suffix.lower())
    if not mime:
        raise HTTPException(415, "暂不支持这种录音格式")
    return business.capture(db, access.user_id, "audio", store, key, size, mime, upload=upload, etag=etag)


def signed_url(db, row):
    store = operations.storage(db)
    if not isinstance(store, OssStorage):
        raise HTTPException(409, "音频转写需要 OSS 存储")
    url = store.read_url(row.object_key, seconds=86400)
    parsed = httpx.URL(url)
    if (parsed.scheme != "https" or not parsed.query or parsed.userinfo
            or not re.fullmatch(r".+\.oss-[a-z0-9-]+\.aliyuncs\.com", parsed.host)
            or "-internal." in parsed.host):
        raise ValueError("需要 OSS 公网签名地址")
    return url


def start(route, url, options):
    response = httpx.post(route.base_url.rstrip("/") + "/services/audio/asr/transcription",
        headers={"Authorization": "Bearer " + route.api_key, "X-DashScope-Async": "enable"},
        json={"model": route.provider_model, "input": {"file_urls": [url]}, "parameters": options},
        timeout=route.timeout_seconds, follow_redirects=False)
    if 400 <= response.status_code < 500 and response.status_code != 408:
        raise Rejected("转写请求未被接受，请检查录音或稍后重试")
    response.raise_for_status()
    remote = response.json()["output"]["task_id"]
    if not re.fullmatch(r"[\w-]{1,128}", remote):
        raise ValueError("转写任务号异常")
    return remote


def lookup(route, receipt):
    response = httpx.get(route.base_url.rstrip("/") + "/tasks/" + receipt["remote_task"],
        headers={"Authorization": "Bearer " + route.api_key}, timeout=route.timeout_seconds)
    response.raise_for_status()
    data = response.json()
    output = data["output"]
    if output["task_id"] != receipt["remote_task"]:
        raise ValueError("任务号不一致")
    status = output["task_status"]
    if status in {"PENDING", "RUNNING"}:
        return None, {}
    if status in {"FAILED", "CANCELED"} and not data.get("usage", {}).get("duration"):
        raise Rejected("转写失败，请检查录音格式、时长和声道")
    if status != "SUCCEEDED":
        raise ValueError("转写结果待核对")
    usage = {"call:requests": 1}
    if "input:ms" in receipt["meters"]:
        seconds = data["usage"]["duration"]
        if type(seconds) not in (int, float) or seconds < 0:
            raise ValueError("转写计量异常")
        usage["input:ms"] = round(seconds * 1000)
    url = speech.result_url(output["results"][0]["transcription_url"])
    token = speech._downloading.set(True)
    try:
        with httpx.stream("GET", url, timeout=route.timeout_seconds, follow_redirects=False) as result:
            result.raise_for_status()
            body = bytearray()
            for chunk in result.iter_bytes():
                body.extend(chunk)
                if len(body) > 128 * 1024**2:
                    raise ValueError("文字稿过大")
    finally:
        speech._downloading.reset(token)
    import json
    lines = []
    for track in json.loads(body)["transcripts"]:
        for sentence in track["sentences"]:
            begin, end, text = sentence["begin_time"], sentence["end_time"], sentence["text"]
            speaker = sentence.get("speaker_id")
            if (type(begin) is not int or type(end) is not int or not 0 <= begin <= end
                    or not isinstance(text, str) or speaker is not None and type(speaker) is not int):
                raise ValueError("转写片段异常")
            lines.append({"begin": begin, "end": end, "text": text, "speaker": speaker})
    lines.sort(key=lambda line: line["begin"])
    return lines, {key: usage[key] for key in receipt["meters"]}


class Rename(records.Input):
    work_id: UUID
    version: int = Field(ge=1)
    speaker: int = Field(ge=0)
    name: str = Field(min_length=1, max_length=40)


def rename(db, uid, payload):
    work = records.owned(db, uid, AudioWork, payload.work_id, lock=True)
    transcript = work.segments.get("transcript", {})
    if work.version != payload.version or not any(
            line["speaker"] == payload.speaker for line in transcript.get("lines", [])):
        raise HTTPException(409, "文字稿已变化，请刷新后重试")
    names = {**transcript["names"], str(payload.speaker): payload.name}
    work.version += 1
    work.segments = {"transcript": {**transcript, "names": names, "version": work.version}}
    db.commit()
    return records.detail(db, uid, work.id)
