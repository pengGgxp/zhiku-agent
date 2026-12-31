"""标准模型与供应商线路共用的技术参数。"""
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from .video import ADAPTERS
from .thinking import ThinkingConfig
from .capabilities import ImageConfig

TokenLimit = Annotated[int, Field(strict=True, ge=1, le=2_147_483_647)]
Modality = Annotated[str, Field(min_length=1, max_length=32, pattern=r"^[a-z][a-z0-9_-]*$")]


class TechnicalParameters(BaseModel):
    """省略和空值均不代表支持或不支持；线路可覆盖已知属性。"""

    model_config = ConfigDict(extra="forbid", strict=True)
    context_window: TokenLimit | None = None
    max_input_tokens: TokenLimit | None = None
    max_output_tokens: TokenLimit | None = None
    input_modalities: list[Modality] | None = Field(default=None, max_length=16)
    output_modalities: list[Modality] | None = Field(default=None, max_length=16)
    supports_tools: bool | None = None
    supports_reasoning: bool | None = None
    supports_structured_output: bool | None = None
    supports_temperature: bool | None = None
    supports_attachments: bool | None = None

    @field_validator("input_modalities", "output_modalities")
    @classmethod
    def unique_modalities(cls, value):
        if value is not None and len(set(value)) != len(value):
            raise ValueError("模态不能重复")
        return value

    @model_validator(mode="after")
    def valid_limits(self):
        if self.context_window is not None and any(
                value is not None and value > self.context_window
                for value in (self.max_input_tokens, self.max_output_tokens)):
            raise ValueError("输入或输出上限不能大于上下文窗口")
        return self


class VideoConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    seconds: list[int] = Field(default_factory=lambda: [4, 8, 12], min_length=1, strict=True)
    sizes: list[str] = Field(default_factory=lambda: ["1280x720", "720x1280"], min_length=1)
    first_frame: bool = True
    reference_image: bool = True

    @model_validator(mode="after")
    def known_options(self):
        specs = [s for adapter in ADAPTERS.values() for s in adapter.specs]
        if set(self.seconds) - {s.seconds for s in specs} or set(self.sizes) - {s.size for s in specs}:
            raise ValueError("视频规格不在已接入的模型范围内")
        return self


class CatalogParameters(TechnicalParameters):
    """标准模型专属配置，不能通过线路的普通技术参数覆写。"""
    thinking: ThinkingConfig | None = None
    image_config: ImageConfig | None = None
    video_config: VideoConfig | None = None

    @model_validator(mode="after")
    def check_defaults(self):
        if self.supports_reasoning is False and self.thinking and self.thinking.adapter != "none":
            raise ValueError("请先启用推理能力，或清除思考档位")
        if self.image_config and any(s.credits_per_image is not None or s.cost_per_image is not None
                                     for s in self.image_config.specs):
            raise ValueError("规格价格请在模型定价中维护")
        return self
