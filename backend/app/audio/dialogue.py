"""多人对白：只从已保存的剧本和当前账号的固定样音构造一次请求。"""
import base64
import json
import re

from fastapi import HTTPException

from app.files import business
from app.models import SiteModelProvider
from . import voices

MODEL = "qwen-audio-3.1-tts-next"
METERS = {"input:tokens", "output:tokens", "call:requests"}
MIN_TIMEOUT = 300
NO_RESULT = "未收到对白录音，无法查询原请求。重新生成将按新请求计费。"


def repair_wav(data: bytes) -> bytes:
    """仅修正百炼流式 PCM 头中的占位长度，保留原始采样和其他格式。"""
    if (len(data) < 44 or data[:8] != b"RIFF\xbf\xff\xff\x7f"
            or data[8:22] != b"WAVEfmt \x10\x00\x00\x00\x01\x00"
            or data[36:44] != b"data\x9b\xff\xff\x7f"):
        return data
    frame = int.from_bytes(data[32:34], "little")
    size = len(data) - 44
    if not frame or not size or size % frame:
        raise ValueError("对白采样数据不完整")
    return (data[:4] + (len(data) - 8).to_bytes(4, "little") + data[8:40]
            + size.to_bytes(4, "little") + data[44:])


def limit(config):
    count = config.get("max_references")
    return min(3, count) if count is not None else 3


def compatible(voice):
    return bool(voice.object_key and 0 < voice.size_bytes <= voices.MAX_SAMPLE
                and voice.content_type in {"audio/wav", "audio/x-wav", "audio/mp3", "audio/mpeg"}
                and (voice.kind == "design" or voice.kind == "clone" and voice.settings.get("authorized_at")))


def sample(db, uid, key):
    voice = voices.get(db, uid, key)
    if not compatible(voice):
        raise HTTPException(422, "请选择已授权的固定样音或自动配声")
    return voice


def prepare(db, uid, route, request, work):
    if (not request.get("whole_script") or request["references"] or request["parameters"]
            or request["segment"] not in work.segments):
        raise HTTPException(422, "请先保存角色与台词，再生成完整对白")
    cast, turns = {}, []
    for row in sorted(work.segments.values(), key=lambda r: r.get("position", 0)):
        name = row.get("role", "").strip()
        text = row["text"]
        key = row.get("voice_id", "")
        if not name or not text.strip() or re.search(r"@voice\d", name + text, re.I):
            raise HTTPException(422, "每句需要角色和台词，请勿使用 @voice 编号")
        if cast.setdefault(name, key) != key:
            raise HTTPException(422, "请为同一个角色统一配声")
        turns.append([name, text])
    if not 2 <= len(cast) <= 3:
        raise HTTPException(422, "多人对白支持 2 到 3 个角色")
    keys = list(dict.fromkeys(k for k in cast.values() if k))
    config = db.get(SiteModelProvider, route.mapping_id).technical_parameters["audio"]
    if len(keys) > limit(config):
        raise HTTPException(422, "固定样音数量超出线路限制，请改用自动配声")
    for key in keys:
        sample(db, uid, key)
    assignments = {name: f"@voice{keys.index(key) + 1}" if key else "自动分配独立音色"
                   for name, key in cast.items()}
    prompt = ("生成一段自然的多人对白。逐句按顺序朗读台词，不改写，不念角色名，不加旁白或音乐。"
              "同一角色保持相同音色，自动配声的角色音色要互相区分。角色配声："
              + json.dumps(assignments, ensure_ascii=False) + "\n剧本（角色、台词）："
              + json.dumps(turns, ensure_ascii=False))
    if len(prompt) > 10000:
        raise HTTPException(422, "剧本和配声指令合计超过 10000 字符，请缩短剧本。原稿已保存。")
    request["dialogue"] = {"prompt": prompt, "voices": keys, "cast": cast, "roles": [r for r, _ in turns]}


def content(db, uid, snapshot):
    parts = []
    for key in snapshot["voices"]:
        row = sample(db, uid, key)
        data = business.read(db, uid, "audio", row.object_key, limit=voices.MAX_SAMPLE)
        mime = {"audio/x-wav": "audio/wav", "audio/mp3": "audio/mpeg"}.get(row.content_type, row.content_type)
        parts.append({"audio": f"data:{mime};base64," + base64.b64encode(data).decode()})
    return {"text_prompt": snapshot["prompt"], **({"references": parts} if parts else {})}
