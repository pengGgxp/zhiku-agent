"""识别聊天附件格式，校验大小与时长并提取文档正文。"""
import io
from itertools import chain
from pathlib import Path
import struct
import wave
import zipfile
import zlib

from fastapi import HTTPException

MAX_BYTES = 20 * 1024 * 1024
MAX_IMAGE_BYTES = 10 * 1024 * 1024
MAX_TEXT = 100_000
MAX_AUDIO_SECONDS = 20 * 60
DOCUMENT_SUFFIXES = {".pdf", ".txt", ".md", ".csv", ".docx", ".xlsx"}
IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}
AUDIO_TYPES = {".wav": "audio/wav", ".mp3": "audio/mpeg"}
VIDEO_TYPES = {".mp4": "video/mp4", ".m4v": "video/x-m4v", ".mov": "video/quicktime",
               ".webm": "video/webm", ".mkv": "video/x-matroska", ".avi": "video/x-msvideo"}
DOCUMENT_TYPES = {".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}
ATTACHMENT_SUFFIXES = DOCUMENT_SUFFIXES | IMAGE_TYPES.keys() | AUDIO_TYPES.keys() | VIDEO_TYPES.keys()


def _mp3_seconds(data):
    """校验连续 MPEG Layer III 帧，并按实际帧数计时（含变码率）。"""
    pos, end, seconds, frames = 0, len(data), 0.0, 0
    if data[:3] == b"ID3":
        if len(data) < 10 or data[3] not in (2, 3, 4) or any(x & 128 for x in data[6:10]):
            raise ValueError
        pos = 10 + sum(x << (7 * (3 - n)) for n, x in enumerate(data[6:10]))
        if data[3] == 4 and data[5] & 16:
            pos += 10
    if end >= 128 and data[-128:-125] == b"TAG":
        end -= 128
    while pos + 4 <= end:
        h = int.from_bytes(data[pos:pos + 4], "big")
        version, bitrate, rate = (h >> 19) & 3, (h >> 12) & 15, (h >> 10) & 3
        if h >> 21 != 0x7ff or (h >> 17) & 3 != 1 or version == 1 or bitrate in (0, 15) or rate == 3:
            raise ValueError
        frequency = (44100, 48000, 32000)[rate] // {3: 1, 2: 2, 0: 4}[version]
        table = ((0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320) if version == 3 else
                 (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160))
        pos += (144000 if version == 3 else 72000) * table[bitrate] // frequency + ((h >> 9) & 1)
        seconds += (1152 if version == 3 else 576) / frequency
        frames += 1
        if seconds > MAX_AUDIO_SECONDS:
            raise HTTPException(413, "音频不能超过 20 分钟，请分段后上传")
    if pos != end or frames < 2:
        raise ValueError
    return seconds


def _audio_seconds(data, suffix):
    try:
        if suffix == ".mp3":
            return _mp3_seconds(data)
        if (data[:4] != b"RIFF" or data[8:12] != b"WAVE"
                or int.from_bytes(data[4:8], "little") + 8 != len(data)):
            raise ValueError
        with wave.open(io.BytesIO(data), "rb") as stream:
            channels, sample_bytes, sample_rate = stream.getnchannels(), stream.getsampwidth(), stream.getframerate()
            frames = stream.getnframes()
            if not frames or channels not in (1, 2) or sample_bytes not in (1, 2, 3, 4) or not 8000 <= sample_rate <= 192000:
                raise ValueError
            if len(stream.readframes(frames)) != frames * channels * sample_bytes:
                raise ValueError
            seconds = frames / sample_rate
        if seconds > MAX_AUDIO_SECONDS:
            raise HTTPException(413, "音频不能超过 20 分钟，请分段后上传")
        return seconds
    except (ValueError, wave.Error, EOFError, struct.error):
        raise HTTPException(415, "音频无法读取，请重新导出为 PCM WAV 或 MP3") from None


def image_size(data, suffix):
    """读取受限的图片尺寸，避免解码用户提供的压缩像素。"""
    try:
        if suffix == ".png" and data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR":
            offset, has_pixels = 8, False
            while offset + 12 <= len(data):
                size = int.from_bytes(data[offset:offset + 4], "big")
                block = data[offset + 4:offset + 8 + size]
                end = offset + 12 + size
                if end > len(data) or zlib.crc32(block) != int.from_bytes(data[end - 4:end], "big"):
                    break
                if block[:4] == b"acTL":
                    break
                has_pixels |= block[:4] == b"IDAT" and size > 0
                if block[:4] == b"IEND" and has_pixels and end == len(data):
                    return struct.unpack(">II", data[16:24])
                offset = end
        if suffix in (".jpg", ".jpeg") and data[:2] == b"\xff\xd8" and data.endswith(b"\xff\xd9"):
            offset = 2
            while offset < len(data):
                if data[offset] != 255:
                    break
                while offset < len(data) and data[offset] == 255:
                    offset += 1
                marker = data[offset]
                offset += 1
                if marker in (0xD8, 0xD9, 0x01) or 0xD0 <= marker <= 0xD7:
                    continue
                size = struct.unpack(">H", data[offset:offset + 2])[0]
                if size < 2:
                    break
                if marker in (0xC0, 0xC1, 0xC2):
                    height, width = struct.unpack(">HH", data[offset + 3:offset + 7])
                    return width, height
                offset += size
        if (suffix == ".webp" and data[:4] == b"RIFF" and data[8:12] == b"WEBP"
                and int.from_bytes(data[4:8], "little") + 8 == len(data)):
            kind = data[12:16]
            if kind == b"VP8X" and not data[20] & 2:
                return 1 + int.from_bytes(data[24:27], "little"), 1 + int.from_bytes(data[27:30], "little")
            if kind == b"VP8 " and data[23:26] == b"\x9d\x01\x2a":
                width, height = struct.unpack("<HH", data[26:30])
                return width & 0x3FFF, height & 0x3FFF
            if kind == b"VP8L" and data[20] == 0x2F:
                bits = int.from_bytes(data[21:25], "little")
                return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
    except (IndexError, struct.error):
        pass
    raise HTTPException(415, "图片无法读取，请重新导出为 PNG、JPEG 或静态 WebP")


def pdf_text(data):
    """先验证 PDF 结构；无文字、提取失败或超限不影响原生输入。"""
    from ..knowledge.ingestion.parsers import PdfParsingError, pdf_pages
    if not data.startswith(b"%PDF-"):
        raise HTTPException(415, "文件不是有效的 PDF")
    try:
        pages = pdf_pages(data)
    except PdfParsingError as exc:
        raise HTTPException(415, str(exc)) from None
    if len(pages) > 200:
        raise HTTPException(413, "对话附件最多支持 200 页 PDF，请拆分或添加到知识库")
    text, size = [], 0
    try:
        for page in pages:
            value = page.extract_text() or ""
            size += len(value) + 1
            if size > MAX_TEXT:
                return ""
            text.append(value)
    except Exception:
        return ""
    return "\n".join(text).strip()


def attachment_metadata(data, filename):
    suffix = Path(filename).suffix.lower()
    if not data or len(data) > MAX_BYTES:
        raise HTTPException(413, "对话附件不能超过 20 MiB，且不能为空")
    if suffix in IMAGE_TYPES:
        if len(data) > MAX_IMAGE_BYTES:
            raise HTTPException(413, "单张图片不能超过 10 MiB")
        width, height = image_size(data, suffix)
        if not width or not height or width * height > 40_000_000:
            raise HTTPException(413, "图片尺寸过大，请缩小后重试")
        return {"content_type": IMAGE_TYPES[suffix], "kind": "image", "width": width, "height": height,
                "text_content": None}
    if suffix in VIDEO_TYPES:
        if suffix in {".mkv", ".webm"}:
            valid = data.startswith(b"\x1a\x45\xdf\xa3")
        elif suffix == ".avi":
            valid = data.startswith(b"RIFF") and data[8:12] == b"AVI "
        else:
            valid = data[4:8] in {b"ftyp", b"moov", b"mdat", b"wide", b"free"}
        if not valid:
            raise HTTPException(415, "视频格式与文件扩展名不符，请检查文件")
        return {"content_type": VIDEO_TYPES[suffix], "kind": "video", "width": None, "height": None,
                "text_content": None}
    if suffix in AUDIO_TYPES:
        _audio_seconds(data, suffix)
        return {"content_type": AUDIO_TYPES[suffix], "kind": "audio", "width": None, "height": None,
                "text_content": None}
    if suffix not in DOCUMENT_TYPES:
        raise HTTPException(415, "该格式暂不能作为对话附件，请在对话中通过资源工具读取")
    return {"content_type": DOCUMENT_TYPES[suffix], "kind": "document", "width": None, "height": None,
            "text_content": pdf_text(data) if suffix == ".pdf" else extract_document(data, filename)}


def extract_document(data, filename):
    from ..knowledge.ingestion.parsers import PdfParsingError, parse_document
    def bounded(lines):
        parts, count = [], 0
        for line in lines:
            count += len(line) + 1
            if count > MAX_TEXT:
                raise HTTPException(413, "文档文字过多，请拆分或添加到知识库后提问")
            parts.append(line)
        return "\n".join(parts)
    try:
        suffix = Path(filename).suffix.lower()
        if suffix in (".docx", ".xlsx"):
            with zipfile.ZipFile(io.BytesIO(data)) as archive:
                entries = archive.infolist()
                if len(entries) > 2048 or sum(item.file_size for item in entries) > 50 * 1024 * 1024:
                    raise HTTPException(413, "文档内容过多，请拆分后上传")
        if suffix == ".pdf":
            text = pdf_text(data)
        elif suffix == ".xlsx":
            from openpyxl import load_workbook
            workbook = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
            def lines():
                scanned = 0
                for sheet in workbook.worksheets:
                    yield sheet.title
                    for row in sheet.iter_rows(values_only=True):
                        scanned += len(row)
                        if scanned > 200_000:
                            raise HTTPException(413, "表格内容过多，请缩小范围后上传")
                        yield " | ".join("" if value is None else str(value) for value in row)
            try:
                text = bounded(lines())
            finally:
                workbook.close()
        elif suffix == ".docx":
            from docx import Document
            document = Document(io.BytesIO(data))
            text = bounded(chain(
                (p.text for p in document.paragraphs),
                (" | ".join(cell.text for cell in row.cells) for table in document.tables for row in table.rows),
            ))
        else:
            if b"\x00" in data or data.decode("utf-8", errors="replace").count("\ufffd") > max(3, len(data) // 100):
                raise ValueError("Not a readable text document")
            text, _ = parse_document(filename, "", data)
    except HTTPException:
        raise
    except PdfParsingError as exc:
        raise HTTPException(415, str(exc)) from None
    except Exception:
        raise HTTPException(415, "文件无法读取，请检查格式或重新导出") from None
    if not text.strip():
        raise HTTPException(422, "未能读取文档文字；扫描件请上传页面图片，或添加到知识库后提问")
    if len(text) > MAX_TEXT:
        raise HTTPException(413, "文档文字过多，请拆分或添加到知识库后提问")
    return text
