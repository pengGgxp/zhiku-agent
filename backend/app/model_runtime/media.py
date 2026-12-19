"""把鉴权后加载的消息附件转换成对应协议的内联输入。"""

import base64


PROTOCOL_INPUT_MODALITIES = {
    "chat_completions": frozenset(("text", "image", "pdf", "audio")),
    "responses": frozenset(("text", "image", "pdf", "audio")),
    "anthropic": frozenset(("text", "image", "pdf")),
    "gemini": frozenset(("text", "image", "pdf", "audio")),
}
AUDIO_TYPES = {"wav": "audio/wav", "mp3": "audio/mpeg"}
GEMINI_INLINE_MAX_BYTES = 20_000_000
IMAGE_TYPES = frozenset(("image/jpeg", "image/png", "image/webp", "image/gif"))
MODALITY = {"image_url": "image", "input_file": "pdf", "input_audio": "audio"}
LABEL = {"image": "图片", "pdf": "原生 PDF", "audio": "音频"}


def invalid(message):
    from .client import LLMNotExecutedError

    raise LLMNotExecutedError(message)


def _base64(data):
    if isinstance(data, str) and data:
        try:
            if base64.b64decode(data, validate=True):
                return data
        except ValueError:
            pass
    invalid("附件编码无效，请重新上传")


def _data_uri(url, accepted):
    content_type, separator, data = url.removeprefix("data:").partition(";base64,")
    if not url.startswith("data:") or not separator or content_type not in accepted:
        invalid("附件格式无效，请重新上传")
    return content_type, _base64(data)


def content_part(part, protocol, role):
    """只转换已知输入类型，未知或不支持的内容在发请求前明确报错。"""
    kind = part.get("type") if isinstance(part, dict) else None
    if kind == "text" and isinstance(part.get("text"), str):
        if protocol == "gemini":
            return {"text": part["text"]}
        return {"type": "input_text" if protocol == "responses" else "text", "text": part["text"]}
    modality = MODALITY.get(kind) if isinstance(kind, str) else None
    if modality is None:
        invalid("无法发送此消息内容，请重新选择附件")
    if role != "user" or modality not in PROTOCOL_INPUT_MODALITIES[protocol]:
        invalid(f"当前接口不支持此消息中的{LABEL[modality]}，请更换模型或移除附件")
    if modality == "image":
        image = part.get("image_url")
        url = image.get("url") if isinstance(image, dict) else None
        if not isinstance(url, str) or not url:
            invalid("图片附件无效，请重新上传")
        detail = image.get("detail", "auto")
        if protocol == "chat_completions":
            return {"type": "image_url", "image_url": {"url": url, "detail": detail}}
        if protocol == "responses":
            return {"type": "input_image", "image_url": url, "detail": detail}
        if not url.startswith("data:"):
            invalid("原生接口仅接受已鉴权的图片资源")
        mime, data = _data_uri(url, IMAGE_TYPES)
    elif modality == "pdf":
        filename, url = part.get("filename"), part.get("file_data")
        if not isinstance(filename, str) or not filename.casefold().endswith(".pdf") or not isinstance(url, str):
            invalid("PDF 附件无效，请重新上传")
        mime, data = _data_uri(url, ("application/pdf",))
        if protocol == "chat_completions":
            return {"type": "file", "file": {"filename": filename, "file_data": url}}
        if protocol == "responses":
            return {"type": "input_file", "filename": filename, "file_data": url}
    else:
        audio = part.get("input_audio")
        fmt = audio.get("format") if isinstance(audio, dict) else None
        if not isinstance(fmt, str) or fmt not in AUDIO_TYPES:
            invalid("请选择 WAV 或 MP3 音频")
        data = _base64(audio.get("data"))
        if protocol == "chat_completions":
            return {"type": "input_audio", "input_audio": {"format": fmt, "data": data}}
        if protocol == "responses":
            return {"type": "input_audio", "audio_url": f"data:{AUDIO_TYPES[fmt]};base64,{data}"}
        mime = "audio/mp3" if fmt == "mp3" else AUDIO_TYPES[fmt]
    if protocol == "anthropic":
        return {"type": "document" if modality == "pdf" else "image",
                "source": {"type": "base64", "media_type": mime, "data": data}}
    return {"inlineData": {"mimeType": mime, "data": data}}


def chat_completions_messages(messages):
    """保留分轮、工具配对和顺序，只替换结构化消息内容。"""
    return [{**message, "content": [content_part(part, "chat_completions", message.get("role"))
                                   for part in message["content"]]}
            if isinstance(message.get("content"), list) else message for message in messages]
