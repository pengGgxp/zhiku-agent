"""从原件生成可复现的页和局部图；图片只在请求期间存在。"""
import base64
import hashlib
import io
import subprocess
from functools import wraps
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock

import pypdfium2 as pdf
from PIL import Image, ImageOps

from app.infra.storage import download_fileobj
from app.models import Chunk

IMAGES = {".jpg", ".jpeg", ".png", ".webp"}
OFFICE = {".ppt", ".pptx", ".docx"}
PAGED = IMAGES | OFFICE | {".pdf"}
_pdf_lock = Lock()


def serialized_pdf(func):
    """PDFium 不支持同进程多线程同时调用。"""
    @wraps(func)
    def run(*args, **kwargs):
        with _pdf_lock:
            return func(*args, **kwargs)
    return run


def visual_model(model):
    return bool(model and model.startswith(("tongyi-embedding-vision-flash", "qwen3-vl-embedding")))


def measured_input(usage):
    """通义 Flash 已合计图片用量；VL 系列另列图片用量，不含输出。"""
    if not isinstance(usage, dict):
        return None
    tokens = next((usage[key] for key in ("input_tokens", "prompt_tokens", "total_tokens",
                   "promptTokenCount", "totalTokenCount") if type(usage.get(key)) is int
                   and 0 <= usage[key] <= 2_147_483_647), None)
    if "image_tokens" in usage and "input_tokens" in usage:
        image = usage["image_tokens"]
        if type(image) is not int or image < 0 or type(usage["input_tokens"]) is not int or usage["input_tokens"] < 0:
            return None
        tokens = image + usage["input_tokens"]
        if tokens > 2_147_483_647:
            return None
    return tokens


def native_url(base, service):
    root = base.rstrip("/").removesuffix("/compatible-mode/v1").removesuffix("/api/v1").removesuffix("/v1")
    return f"{root}/api/v1/services/{service}"


def page_pdf(suffix, content):
    if suffix in OFFICE:
        with TemporaryDirectory() as folder:
            path = Path(folder)
            source = path / ("original" + suffix)
            source.write_bytes(content)
            subprocess.run(["soffice", "--headless", "--norestore", "--safe-mode",
                            f"-env:UserInstallation={(path / 'profile').as_uri()}",
                            "--convert-to", "pdf", "--outdir", folder, str(source)],
                           check=True, timeout=120, capture_output=True)
            return (path / "original.pdf").read_bytes()
    if suffix in IMAGES:
        out = io.BytesIO()
        with Image.open(io.BytesIO(content)) as image:
            ImageOps.exif_transpose(image).convert("RGB").save(out, "PDF", quality=95)
        return out.getvalue()
    return content


def original_pdf(document):
    with download_fileobj(document.object_key) as source:
        data = source.read()
    if hashlib.sha256(data).hexdigest() != document.content_hash:
        raise ValueError("原件版本已变化")
    return page_pdf(Path(document.filename).suffix.lower(), data)


def visual_kind(chunk):
    if chunk.source_locations:
        kind = chunk.source_locations[0]["block_type"]
        if kind in ("visual_page", "visual_crop", "visual_image"):
            return kind
    return None


def regions(page):
    """将独立插图的 PDF 坐标转换为左上原点的相对坐标。"""
    if page.get_rotation():
        return []
    width, height = page.get_size()
    left, bottom, _, _ = page.get_bbox()
    boxes = []
    for obj in page.get_objects(filter=[pdf.raw.FPDF_PAGEOBJ_IMAGE], max_depth=1):
        x, y, right, top = obj.get_bounds()
        box = [max(0, (x-left)/width), max(0, 1-(top-bottom)/height),
               min(1, (right-left)/width), min(1, 1-(y-bottom)/height)]
        w, h = box[2]-box[0], box[3]-box[1]
        if min(w, h) >= .1 and .025 <= w*h <= .85 and box not in boxes:
            boxes.append(box)
    return sorted(boxes, key=lambda b: (b[2]-b[0])*(b[3]-b[1]), reverse=True)[:8]


def scan_regions(page):
    """按连续留白拆分扫描页的多幅插图，单幅或密集正文只保留整页。"""
    def bands(projection):
        size = len(projection)
        start = last = None
        for pos, ink in enumerate(projection):
            if not ink:
                continue
            if last is None or pos - last > size * .025:
                if last is not None and last - start > size * .13:
                    yield start, last + 1
                start = pos
            last = pos
        if last is not None and last - start > size * .13:
            yield start, last + 1

    bitmap = page.render(scale=768/max(page.get_size()), grayscale=True)
    mask = bitmap.to_pil().point(lambda pixel: 255 if pixel < 210 else 0)
    width, height = mask.size
    boxes = []
    for top, bottom in bands(mask.getprojection()[1]):
        row = mask.crop((0, top, width, bottom))
        for left, right in bands(row.getprojection()[0]):
            boxes.append([max(0, left/width-.01), max(0, top/height-.01),
                          min(1, right/width+.01), min(1, bottom/height+.01)])
    return boxes if 2 <= len(boxes) <= 8 else []


@serialized_pdf
def page_chunks(data, filename, start=0):
    """每页保留完整原生文本，局部图只记录定位信息。"""
    chunks, parts = [], []
    offset = 0
    image = Path(filename).suffix.lower() in IMAGES
    with pdf.PdfDocument(data) as source:
        for index in range(len(source)):
            page = source[index]
            textpage = page.get_textpage()
            text = textpage.get_text_bounded().replace("\x00", "").strip()
            textpage.close()
            if parts:
                offset += 2
            parts.append(text)
            boxes = [] if image else regions(page)
            if not image and not boxes and not text:
                boxes = scan_regions(page)
            for box in [None, *boxes]:
                kind = "visual_image" if image else "visual_crop" if box else "visual_page"
                value = "" if box else text
                location = dict(page_number=index+1, block_type=kind, bbox=box,
                                char_start=offset, char_end=offset+len(value))
                chunks.append(Chunk(ordinal=start+len(chunks), text=value,
                    token_count=402 + (len(value)+2)//3, char_start=offset, char_end=offset+len(value),
                    content_hash=hashlib.sha256(value.encode()).hexdigest(), source_locations=[location]))
            offset += len(text)
            page.close()
    return "\n\n".join(parts), chunks


@serialized_pdf
def render(data, chunk):
    with pdf.PdfDocument(data) as source:
        page = source[chunk.page_number-1]
        width, height = page.get_size()
        box = chunk.source_locations[0].get("bbox")
        crop = (0, 0, 0, 0)
        if box:
            x, y, right, bottom = box
            crop = (width*x, height*(1-bottom), width*(1-right), height*y)
            width, height = width*(right-x), height*(bottom-y)
        bitmap = page.render(scale=1536/max(width, height), crop=crop)
        out = io.BytesIO()
        bitmap.to_pil().convert("RGB").save(out, "JPEG", quality=90)
        return out.getvalue()


def picture(data, chunk):
    return {"image": "data:image/jpeg;base64," + base64.b64encode(render(data, chunk)).decode()}


def embedding_input(data, chunk):
    item = picture(data, chunk)
    if chunk.text:
        item["text"] = chunk.text[:1700]
    return item
