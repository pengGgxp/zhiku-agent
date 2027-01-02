"""图片任务与管理接口的请求模型。"""
from uuid import UUID

from app.workbench.contracts import Target

from pydantic import BaseModel, ConfigDict, Field, model_validator


class Reference(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: UUID
    revision: str | None = Field(default=None, min_length=1, max_length=256)
    version: int = Field(ge=1, strict=True)


class ImageInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    model_id: UUID | None = None
    operation: str = Field(pattern="^(generate|edit)$", default="generate")
    prompt: str = Field(min_length=1, max_length=12000)
    size: str | None = Field(default=None, min_length=1, max_length=40)
    quality: str | None = Field(default=None, min_length=1, max_length=40)
    count: int = Field(default=1, ge=1, le=4, strict=True)
    references: list[Reference] = Field(default_factory=list, max_length=8)

    @model_validator(mode="after")
    def valid_operation(self):
        if not self.prompt.strip() or (self.operation == "edit") != bool(self.references):
            raise ValueError("编辑图片需要参考资源，生成图片不能携带参考资源")
        return self


class CreateInput(ImageInput):
    idempotency_key: UUID


class StudioQuote(BaseModel):
    """报价只需要规格与参考资源，不传输未提交的画面描述。"""
    model_config = ConfigDict(extra="forbid")
    model_id: UUID
    size: str = Field(min_length=1, max_length=40)
    quality: str = Field(min_length=1, max_length=40)
    count: int = Field(ge=1, le=4, strict=True)
    references: list[Reference] = Field(default_factory=list, max_length=8)

    @property
    def operation(self):
        return "edit" if self.references else "generate"


class StudioItem(StudioQuote):
    prompt: str = Field(min_length=1, max_length=12000)
    confirmed_credits: str = Field(pattern=r"^[0-9]{1,20}(\.[0-9]{1,16})?$")


class StudioBatch(BaseModel):
    target: Target | None = None
    model_config = ConfigDict(extra="forbid")
    idempotency_key: UUID
    items: list[StudioItem] = Field(min_length=1, max_length=8)


class StudioEstimate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    items: list[StudioQuote] = Field(min_length=1, max_length=8)


class SettingsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=0)
    generate_model_id: UUID | None = None
    edit_model_id: UUID | None = None


class ImageModelOptionInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    operation: str = Field(pattern="^(generate|edit)$")
    model_id: UUID
    enabled: bool = Field(default=True, strict=True)
    sort_order: int = Field(default=0, ge=0, le=2147483647, strict=True)
    description: str = Field(default="", max_length=500)
    agent_selectable: bool = Field(default=True, strict=True)
    user_selectable: bool = Field(default=True, strict=True)


class ImageModelOptionsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=0, strict=True)
    options: list[ImageModelOptionInput]

    @model_validator(mode="after")
    def unique_options(self):
        if len({(item.operation, item.model_id) for item in self.options}) != len(self.options):
            raise ValueError("同一种图片操作不能重复添加同一模型")
        return self


class Resolution(BaseModel):
    model_config = ConfigDict(extra="forbid")
    confirmed_images: int = Field(ge=0, le=4, strict=True)
    reason: str = Field(min_length=5, max_length=300)
