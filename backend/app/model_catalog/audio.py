"""音频线路与计量规格。"""
from typing import Literal, get_args

from pydantic import Field, BaseModel, ConfigDict

AudioCapability = Literal["speech_synthesis", "speech_recognition", "voice_cloning", "voice_design",
                          "music_generation", "sound_generation", "audio_edit", "audio_separation"]
AUDIO = get_args(AudioCapability)
Capability = Literal["chat", "image_generation", "image_edit", "video_generation", "video_edit", "embedding", "rerank", AudioCapability]


class AudioProtocol(BaseModel):
    """同一线路上对用户和 Agent 公布的原生能力限制。"""

    model_config = ConfigDict(extra="forbid", strict=True)
    protocol: Literal["bailian_audio", "volcengine_audio", "siliconflow_audio"]
    max_references: int | None = Field(default=None, ge=0, le=100)
    max_seconds: int | None = Field(default=None, ge=1, le=2_147_483)
    streaming: bool = False


METERS = {
    "input:bytes": "输入字节", "input:characters": "输入字符", "input:tokens": "输入 Token", "input:audio_tokens": "参考音频 Token",
    "output:tokens": "输出 Token", "input:ms": "输入毫秒", "output:ms": "输出毫秒",
    "tracks:ms": "分轨累计毫秒", "plain:songs": "无参考歌曲（首）", "reference:songs": "带参考歌曲（首）",
    "created:voices": "创建音色（个）", "call:requests": "调用次数",
}


def validate_meters(capability, specs):
    keys = {spec.key for spec in specs}
    if not keys <= METERS.keys():
        raise ValueError("未知的音频计量项")
    if "tracks:ms" in keys and (capability != "audio_separation" or "output:ms" in keys):
        raise ValueError("分轨累计时长仅用于音轨分离，不可重复计算输出时长")
    if keys & {"plain:songs", "reference:songs"} and capability != "music_generation":
        raise ValueError("按首计量仅用于音乐生成")
    if "created:voices" in keys and capability not in {"voice_cloning", "voice_design"}:
        raise ValueError("按音色计量仅用于复刻或设计")
    for spec in specs:
        spec.label = METERS[spec.key]
