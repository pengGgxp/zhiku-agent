"""仅为模型生成有界图片副本，不改变附件原件。"""
import base64
from io import BytesIO
from math import ceil, sqrt

from PIL import Image, ImageOps


class ImageBudget:
    def __init__(self, available=8_000_000):
        self.remaining = available
        self.pixels = 18_000_000
        self.slots = 16

    def project(self, raw, mime, check):
        """按阅读顺序生成完整的一组分片；不足时整图改用引用。"""
        if self.slots <= 0 or self.remaining <= 0 or self.pixels <= 0:
            return []
        try:
            with Image.open(BytesIO(raw)) as source:
                w, h = source.size
                if w * h > 40_000_000:
                    return []
                if max(w, h) <= 2048 and w * h <= self.pixels and len(raw) <= min(self.remaining, 1_500_000):
                    return self.consume([(raw, mime, w, h)])
                ImageOps.exif_transpose(source, in_place=True)
                w, h = source.size
                vertical = h >= w
                long, short = max(w, h), min(w, h)
                scale = min(1, sqrt(min(self.pixels, 12_000_000) / (w * h)))
                if long < short * 3:
                    scale = min(scale, 2048 / long)
                count = ceil(long * scale / 2048)
                if count > self.slots or short * scale < min(short, 320):
                    return []
                parts, total = [], 0
                for i in range(count):
                    if check:
                        check()
                    start, end = i * long // count, (i + 1) * long // count
                    box = (0, start, w, end) if vertical else (start, 0, end, h)
                    tile = source.crop(box)
                    size = tuple(max(1, int(n * scale)) for n in tile.size)
                    if size != tile.size:
                        tile = tile.resize(size, Image.Resampling.LANCZOS)
                    if tile.has_transparency_data:
                        rgba = tile.convert("RGBA")
                        tile = Image.new("RGB", size, "white")
                        tile.paste(rgba, mask=rgba.getchannel("A"))
                    buffer = BytesIO()
                    tile.convert("RGB").save(buffer, "JPEG", quality=86)
                    total += buffer.tell()
                    if total > self.remaining:
                        return []
                    parts.append((buffer.getvalue(), "image/jpeg", *size))
                return self.consume(parts)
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
