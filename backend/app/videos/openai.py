"""OpenAI Videos 协议；所有内容均通过原连接读取。"""
import re
from base64 import b64encode

import httpx

from app.files.workspace import MAX_BYTES
from app.model_catalog.video import ADAPTERS, DEFAULT


class Rejected(Exception):
    """上游明确拒绝，没有创建任务。"""


def rejection(response):
    """只返回识别出的错误类别，避免透传供应商回显的密钥、提示词或内部地址。"""
    message = response.text[:4096].lower()
    reasons = []
    for terms, explanation in (
        (("unsupported model resolution", "aspect_ratio", "不支持的分辨率"), "不支持所选分辨率或画幅"),
        (("只接受 json", "only accepts json", "application/json"), "接口要求 JSON 请求体，请检查线路协议"),
        (("请求参数不被接受", "invalid parameter"), "请求参数不被接受，请核对线路协议和生成规格"),
        (("duration", "seconds"), "请检查生成时长"),
        (("content_policy_violation", "moderation_blocked"), "内容未通过上游审核"),
    ):
        if any(term in message for term in terms):
            reasons.append(explanation)
    fallback = {401: "线路认证失败", 403: "线路无权访问", 404: "请检查接口地址与模型",
                413: "素材过大", 415: "请求格式不支持", 429: "请求过于频繁或额度不足"}
    detail = "；".join(reasons) or fallback.get(response.status_code, "请检查素材规格、模型线路和额度")
    return Rejected(f"视频服务拒绝请求（{response.status_code}）：{detail}")


def submit(client, model, payload, source, adapter=DEFAULT):
    profile = ADAPTERS.get(adapter)
    if not profile:
        raise Rejected("视频模型适配器不可用")
    fields = {"prompt": payload["prompt"]}
    if payload.get("video"):
        if not profile.edit or not source:
            raise Rejected("视频线路不支持编辑或缺少原片")
        response = client.post("videos/edits", data=fields, files={"video": ("video.mp4", *source)})
    else:
        frame, reference = bool(payload.get("first_frame")), bool(payload.get("reference_image"))
        spec = profile.match(payload.get("size"), payload.get("seconds"), first_frame=frame, reference_image=reference)
        if not spec or (frame and reference) or (bool(source) != (frame or reference)):
            raise Rejected("视频线路不支持该规格或素材，请重新选择")
        fields.update(model=model, seconds=spec.seconds)
        if profile.protocol == "videos_json":
            if reference:
                data, mime = source
                fields["content"] = [{"type": "image_url", "role": "reference_image",
                                      "url": f"data:{mime};base64,{b64encode(data).decode('ascii')}"}]
            response = client.post("videos", json={**fields, **spec.parameters})
        else:
            fields.update(seconds=str(spec.seconds), size=spec.size)
            files = {key: (None, value) for key, value in fields.items()}
            if source:
                suffix = source[1].split("/")[1]
                files["input_reference"] = ("frame." + suffix, *source)
            response = client.post("videos", files=files)
    if response.status_code in (400, 401, 403, 404, 413, 415, 422, 429):
        raise rejection(response)
    identifier = response.raise_for_status().json()["id"]
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,200}", identifier):
        raise ValueError("无效视频标识")
    return identifier


def poll(client, identifier):
    job = client.get(f"videos/{identifier}").raise_for_status().json()
    if job.get("id") != identifier or job.get("status") not in ("queued", "in_progress", "completed", "failed"):
        raise ValueError("视频状态无法确认")
    return job["status"]


def content(client: httpx.Client, identifier):
    with client.stream("GET", f"videos/{identifier}/content") as response:
        response.raise_for_status()
        data = bytearray()
        for part in response.iter_bytes(65536):
            if len(data) + len(part) > MAX_BYTES:
                raise ValueError("视频超出资源库文件大小限制")
            data.extend(part)
    if len(data) < 16 or data[4:8] != b"ftyp":
        raise ValueError("未收到 MP4 文件")
    return bytes(data)
