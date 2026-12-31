"""视频模型适配：将可售规格与上游实际接受的参数放在一起。"""
from dataclasses import dataclass, replace
from urllib.parse import urlsplit


@dataclass(frozen=True)
class Spec:
    size: str
    seconds: int
    first_frame: bool = False
    parameters: dict | None = None
    reference_image: bool = False

    def supports(self, size, seconds, *, first_frame=False, reference_image=False):
        return (self.size, self.seconds) == (size, seconds) and (
            self.first_frame or not first_frame) and (self.reference_image or not reference_image)

    def public(self):
        return {"size": self.size, "seconds": self.seconds, "first_frame": self.first_frame,
                "reference_image": self.reference_image}


@dataclass(frozen=True)
class Adapter:
    name: str
    protocol: str
    specs: tuple[Spec, ...]
    edit: bool = False
    host: str = ""
    model: str = ""

    def match(self, size, seconds, **inputs):
        return next((s for s in self.specs if s.supports(size, seconds, **inputs)), None)


DEFAULT = "openai_videos"
ADAPTERS = {
    DEFAULT: Adapter("OpenAI Videos", "openai_videos", tuple(
        Spec(size, seconds, True) for size in ("1280x720", "720x1280", "1792x1024", "1024x1792")
        for seconds in (4, 8, 12)), edit=True),
    "dragonapi_minimax_h3": Adapter("DragonAPI · MiniMax H3", "videos_json", tuple(
        Spec(f"768p:{ratio}", seconds, parameters={"resolution": "768p", "aspect_ratio": ratio},
             reference_image=True)
        for ratio in ("16:9", "9:16", "1:1", "4:3", "3:4", "21:9") for seconds in range(4, 31)
    ), host="newapi.dragon3api.com", model="minimax-h3"),
    "pixel_seedance_25": Adapter("PIXEL · Seedance 2.5", "videos_json", (
        Spec("1280x720", 4, parameters={"resolution": "720p", "ratio": "16:9"}),
    ), host="api.ai-pixel.online", model="seedance2.5-A"),
}


def adapter_for(mapping, connection):
    # 沿用已保存的线路字段，值是适配器标识，实际传输协议由适配器决定。
    selected = (mapping.technical_parameters or {}).get("video_protocol")
    if selected and selected != "auto":
        return selected
    host = urlsplit(connection.base_url or "").hostname if connection else None
    return next((key for key, item in ADAPTERS.items() if item.host and item.host == host
                 and item.model == mapping.model), DEFAULT)


def specifications(model, adapter):
    """仅在适配器的真实组合上收窄标准模型范围。"""
    from .parameters import VideoConfig

    config = (model.technical_parameters or {}).get("video_config")
    if not config and adapter != DEFAULT:
        return ADAPTERS[adapter].specs
    allowed = VideoConfig.model_validate(config or {})
    return [replace(s, first_frame=s.first_frame and allowed.first_frame,
                    reference_image=s.reference_image and allowed.reference_image)
            for s in ADAPTERS[adapter].specs if s.size in allowed.sizes and s.seconds in allowed.seconds]
