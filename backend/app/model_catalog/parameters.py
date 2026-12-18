"""标准模型与供应商线路共用的技术参数。"""
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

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
