"""视频线路的请求协议与可用规格。"""
from typing import Literal

from .parameters import VideoConfig

VideoProtocol = Literal["openai_videos", "dragonapi_minimax_h3", "pixel_seedance_25"]
DRAGON_SIZE = "768p:16:9"
JSON_SIZES = {"dragonapi_minimax_h3": DRAGON_SIZE, "pixel_seedance_25": "1280x720"}


def protocol_for(mapping):
    return (mapping.technical_parameters or {}).get("video_protocol") or "openai_videos"


def specifications(model, protocol):
    """标准模型的选项与已验证的线路组合取交集，不能按相近分辨率替换。"""
    spec = VideoConfig.model_validate((model.technical_parameters or {}).get("video_config") or {})
    if protocol == "openai_videos":
        return [(s, n, spec.first_frame) for s in spec.sizes if s != DRAGON_SIZE for n in spec.seconds]
    size = JSON_SIZES.get(protocol)
    return [(size, 4, False)] if size in spec.sizes and 4 in spec.seconds else []
