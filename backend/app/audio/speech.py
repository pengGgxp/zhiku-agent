"""单段配音与音色创建。上游回执只在服务端解密，恢复不重发生成。"""
import base64
import json
import logging
from contextvars import ContextVar
from uuid import UUID

import httpx
from fastapi import HTTPException
from pydantic import Field, ValidationError

from app.model_catalog.providers import _decrypt_api_key, _encrypt_api_key
from app.models import AudioTask
from . import dialogue, voices
from .errors import Expired, Rejected
from .voices import SPEAK, CLONE, DESIGN, PRESETS

_BEIJING_RESULT_HOST = "dashscope-result-bj.oss-cn-beijing.aliyuncs.com"
# HTTPX 的请求日志包含完整查询串。只屏蔽当前取件上下文，不影响并发请求。
_downloading = ContextVar("audio_signed_download", default=False)
logging.getLogger("httpx").addFilter(lambda record: not _downloading.get())


def result_url(url: str) -> str:
    """只升级北京结果桶的协议，保留原始路径和签名查询串。"""
    if url.startswith(f"http://{_BEIJING_RESULT_HOST}/"):
        url = "https:" + url[len("http:"):]
    parsed = httpx.URL(url)
    if (parsed.scheme != "https" or parsed.userinfo or parsed.port is not None
            or not parsed.host.endswith((".aliyuncs.com", ".aliyun.com"))):
        raise ValueError("结果地址不符合百炼服务约定")
    return url


class Options(voices.Settings):
    voice_id: str = Field(default="", max_length=100)
    description: str = Field(default="", max_length=500)


def supports(route):
    if route.provider_model == dialogue.MODEL:
        return (route.api_protocol == "bailian_audio" and route.capability == SPEAK
                and {s["key"] for s in route.sale_quote["specs"]} <= dialogue.METERS)
    allowed = {"call:requests", "created:voices"}
    if route.capability == SPEAK:
        allowed = {"call:requests", "input:bytes"} if route.api_protocol == "siliconflow_audio" else {
            "call:requests", "input:tokens", "output:tokens", "input:characters"}
    if not {s["key"] for s in route.sale_quote["specs"]} <= allowed:
        return False
    if route.api_protocol == "siliconflow_audio":
        return route.capability == SPEAK and route.provider_model == "FunAudioLLM/CosyVoice2-0.5B"
    return (route.api_protocol == "bailian_audio" and route.capability in (SPEAK, CLONE, DESIGN)
            and route.provider_model in ("qwen-audio-3.1-tts-plus", "qwen-audio-3.1-tts-flash"))


def mode(row, route):
    from .tasks import upstream_identity
    if route.api_protocol == "siliconflow_audio":
        return "instant" if row.kind == "clone" and row.settings.get("transcript") else None
    if row.kind == "preset":
        return "preset"
    if row.bindings.get(upstream_identity(route)):
        return "ready"
    return "register" if row.kind == "clone" else None


def prepare(db, uid, route, request, receipt, identifier):
    from .tasks import upstream_identity
    try:
        opts = Options.model_validate(request["parameters"])
    except ValidationError:
        raise HTTPException(422, "声音参数不正确") from None
    cap = route.capability
    if request["references"] or (cap != CLONE and not request["text"].strip()):
        raise HTTPException(422, "请填写文稿并使用声音库中的声音")
    if cap == DESIGN:
        if not opts.description or opts.voice_id:
            raise HTTPException(422, "请填写新声音的描述")
        return
    row = voices.get(db, uid, opts.voice_id)
    method = mode(row, route)
    if not method or cap == CLONE and (row.kind != "clone" or method == "instant"):
        raise HTTPException(409, "声音与模型不兼容，请重新选择或另存新设计")
    binding = upstream_identity(route)
    if cap == CLONE:
        source = voices.get(db, uid, row.settings["origin"])
        pending = source.settings.get("pending", {})
        previous = db.get(AudioTask, UUID(pending[binding])) if binding in pending else None
        if previous and previous.status not in ("failed", "cancelled", "deleted"):
            return previous
        if method != "register" or source.bindings.get(binding):
            raise HTTPException(409, "该声音已适配")
        source.settings = {**source.settings, "pending": {**pending, binding: str(identifier)}}
        receipt["origin"] = source.voice_key
    elif method == "register":
        raise HTTPException(409, "请先为此模型注册声音")
    elif method == "ready":
        receipt["remote"] = row.bindings[binding]
    elif method == "preset":
        receipt["remote"] = PRESETS[row.settings["preset"]][1]
    else:
        receipt["instant"] = True
    if cap == SPEAK:
        for field in ("rate", "pitch"):
            request["parameters"].setdefault(field, row.settings.get(field, 1))
        if method == "instant" and request["parameters"]["pitch"] != 1:
            raise HTTPException(422, "即时参考不支持调整音调")


def usage(route, text, actual=None, meters=None):
    units = {"call:requests": 1}
    if route.capability != SPEAK:
        units["created:voices"] = 1
    elif route.api_protocol == "siliconflow_audio":
        units["input:bytes"] = len(text.encode())
    elif actual is None:
        units["input:characters"] = len(text)
    else:
        for unit, field in (("input:characters", "characters"), ("input:tokens", "input_tokens"),
                            ("output:tokens", "output_tokens")):
            if field in actual:
                units[unit] = actual[field]
    keys = set(meters) if meters else {s["key"] for s in route.sale_quote["specs"]}
    if actual is not None and not keys <= units.keys():
        raise ValueError("缺少实际用量")
    return {k: units[k] for k in keys if k in units}


def post(route, path, payload):
    response = httpx.post(route.base_url.rstrip("/") + path, json=payload, timeout=route.timeout_seconds,
                          headers={"Authorization": "Bearer " + route.api_key})
    if response.status_code in (400, 401, 403, 404, 422, 429):
        if response.status_code in (400, 404) and path.endswith("SpeechSynthesizer") and any(
                code in response.text.lower() for code in ("voicenotfound", "voice not found", "voice does not exist")):
            raise Expired("音色已失效，请重新适配或另存新设计")
        raise Rejected("服务拒绝请求，请检查声音、配额和模型配置")
    response.raise_for_status()
    return response


def enrollment(route, fields, **extra):
    return post(route, "/services/audio/tts/customization", {"model": "voice-enrollment",
                "input": fields, **extra}).json()["output"]


def prefix(identifier):
    return "yp" + identifier.hex[:8]


class Speech:
    def validate(self, route, request):
        return usage(route, request["text"])

    def execute(self, route, identifier, request, receipt, source):
        cap, opts, text = route.capability, request["parameters"], request["text"]
        model = route.provider_model
        meters = receipt["meters"]
        if model == dialogue.MODEL:
            response = post(route, "/services/audio/tts/SpeechSynthesizer", {
                "model": model, "input": {**source, "format": "wav", "sample_rate": 24000},
            }).json()
            return {"url": response["output"]["audio"]["url"]}, usage(route, text, response["usage"], meters)
        if source:
            mime, transcript, sample = source
            audio = f"data:{mime};base64," + base64.b64encode(sample).decode()
        if cap in (CLONE, DESIGN):
            fields = dict(action="create_voice", target_model=model, prefix=prefix(identifier))
            if cap == CLONE:
                output = enrollment(route, {**fields, "audio": audio})
            else:
                output = enrollment(route, {**fields, "voice_prompt": opts["description"], "preview_text": text},
                                    parameters={"sample_rate": 24000, "response_format": "wav"})
            result = {"remote": output["voice_id"]}
            if cap == DESIGN:
                result["data"] = output["preview_audio"]["data"]
            return result, usage(route, text, {}, meters)
        if receipt.get("instant"):
            response = post(route, "/audio/speech", {"model": model, "input": text, "speed": opts["rate"],
                "references": [{"audio": audio, "text": transcript}], "response_format": "wav"})
            return {"data": base64.b64encode(response.content).decode()}, usage(route, text, {}, meters)
        response = post(route, "/services/audio/tts/SpeechSynthesizer", {"model": model, "input": {
            "voice": receipt["remote"], "text": text, "rate": opts["rate"], "pitch": opts["pitch"],
            "format": "wav", "sample_rate": 24000}}).json()
        return {"url": response["output"]["audio"]["url"]}, usage(route, text, response["usage"], meters)

    def lookup(self, route, receipt):
        if route.capability != CLONE:
            raise TimeoutError("当前接口无原单查询，请核对供应商记录")
        remote = receipt.get("registered")
        if not remote:
            raise TimeoutError("缺少可核对的音色编号")
        try:
            output = enrollment(route, {"action": "query_voice", "voice_id": remote})
        except Rejected as exc:
            raise TimeoutError() from exc

        if output.get("status") != "OK" or output.get("target_model") != route.provider_model:
            raise TimeoutError()
        return {"remote": remote}, usage(route, "", {}, receipt["meters"])

    def fetch(self, route, result_id):
        data = json.loads(_decrypt_api_key(result_id))
        if "data" in data:
            return base64.b64decode(data["data"], validate=True), "audio/wav"
        url = result_url(data["url"])
        token = _downloading.set(True)
        try:
            response = httpx.get(url, timeout=route.timeout_seconds, follow_redirects=False)
            response.raise_for_status()
        except httpx.HTTPError:
            raise ValueError("百炼音频下载失败") from None
        finally:
            _downloading.reset(token)
        data = response.content
        if route.provider_model == dialogue.MODEL:
            data = dialogue.repair_wav(data)
        return data, "audio/wav"


adapter = Speech()


def freeze(result):
    return _encrypt_api_key(json.dumps(result))
