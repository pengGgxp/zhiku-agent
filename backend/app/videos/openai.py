"""OpenAI Videos 协议；所有内容均通过原连接读取。"""
import re

import httpx

from app.files.workspace import MAX_BYTES


class Rejected(Exception):
    """上游明确拒绝，没有创建任务。"""


def submit(client, model, payload, source):
    fields = {"prompt": payload["prompt"]}
    if payload.get("video"):
        response = client.post("videos/edits", data=fields, files={"video": ("video.mp4", *source)})
    else:
        fields.update(model=model, seconds=str(payload["seconds"]), size=payload["size"])
        files = {key: (None, value) for key, value in fields.items()}
        if source:
            suffix = source[1].split("/")[1]
            files["input_reference"] = ("frame." + suffix, *source)
        response = client.post("videos", files=files)
    if response.status_code in (400, 401, 403, 404, 413, 415, 422, 429):
        raise Rejected(f"视频服务拒绝请求（{response.status_code}），请检查素材规格、模型线路和额度")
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
