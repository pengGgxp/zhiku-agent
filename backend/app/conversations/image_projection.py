"""仅为模型生成有界图片副本，不改变附件原件。"""
import base64
from io import BytesIO
from math import sqrt

from PIL import Image, ImageOps

PREVIEW_EDGE = 2048


def preview_size(width, height):
    scale = min(1, PREVIEW_EDGE / max(width, height))
    return max(1, round(width * scale)), max(1, round(height * scale))


class ImageBudget:
    def __init__(self, available=8_000_000):
        self.remaining = available
        self.pixels = 18_000_000
        self.slots = 16

    def project(self, raw, mime, check):
        """以本地预览预算生成单张完整概览，原件留给文件工具。"""
        if self.slots <= 0 or self.remaining <= 0 or self.pixels <= 0:
            return []
        try:
            with Image.open(BytesIO(raw)) as source:
                w, h = source.size
                if w * h > 40_000_000:
                    return []
                if max(w, h) <= PREVIEW_EDGE and w * h <= self.pixels and len(raw) <= min(self.remaining, 1_500_000):
                    return self.consume([(raw, mime, w, h)])
                if check:
                    check()
                edge = min(max(preview_size(w, h)), int(sqrt(self.pixels * max(w, h) / min(w, h))))
                source.thumbnail((edge, edge), Image.Resampling.LANCZOS)
                image = ImageOps.exif_transpose(source)
                if image.width * image.height > self.pixels:
                    return []
                if image.has_transparency_data:
                    rgba = image.convert("RGBA")
                    image = Image.new("RGB", rgba.size, "white")
                    image.paste(rgba, mask=rgba.getchannel("A"))
                buffer = BytesIO()
                image.convert("RGB").save(buffer, "JPEG", quality=86)
                if buffer.tell() > self.remaining:
                    return []
                return self.consume([(buffer.getvalue(), "image/jpeg", *image.size)])
        except (Image.DecompressionBombError, OSError, ValueError):
            return []

    def consume(self, parts):
        self.slots -= len(parts)
        result = []
        for data, mime, width, height in parts:
            self.remaining -= len(data)
            self.pixels -= width * height
            url = f"data:{mime};base64,{base64.b64encode(data).decode('ascii')}"
            result.append({"type": "image_url", "image_url": {"url": url, "detail": "auto"}})
        return result
