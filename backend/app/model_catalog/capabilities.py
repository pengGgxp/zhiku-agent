"""Validated model protocols and explicit image specifications."""
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator
from app.billing.amounts import CreditRate

ChatProtocol = Literal["chat_completions", "responses", "anthropic", "gemini"]


class ImageSpec(BaseModel):
    """图片传输规格；旧价格字段仅为历史 JSON 迁移兼容。"""
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    operation: Literal["generate", "edit"]
    size: str = Field(min_length=1, max_length=40, pattern=r"^[A-Za-z0-9_:.-]+$")
    quality: str = Field(min_length=1, max_length=40, pattern=r"^[A-Za-z0-9_.-]+$")
    credits_per_image: CreditRate | None = None
    cost_per_image: CreditRate | None = None


class ImageConfig(BaseModel):
    """图片协议与生成约束；价格由标准模型目录统一维护。"""
    model_config = ConfigDict(extra="forbid")
    protocol: Literal["openai_images", "gemini", "responses"] = "openai_images"
    image_model: str | None = Field(default=None, min_length=1, max_length=200)
    generate: bool = False
    edit: bool = False
    max_count: int = Field(default=1, ge=1, le=4, strict=True)
    max_references: int = Field(default=1, ge=1, le=8, strict=True)
    default_size: str = Field(default="1024x1024", min_length=1, max_length=40, pattern=r"^[A-Za-z0-9_:.-]+$")
    default_quality: str = Field(default="standard", min_length=1, max_length=40, pattern=r"^[A-Za-z0-9_.-]+$")
    preset_id: str | None = Field(default=None, max_length=100)
    preset_revision: int | None = Field(default=None, ge=1, strict=True)
    defaults: dict[Literal["generate", "edit"], "ImageDefault"] = Field(default_factory=dict)
    specs: list[ImageSpec] = Field(default_factory=list, max_length=100)

    @model_validator(mode="after")
    def validate_specs(self):
        if self.protocol == "responses" and (self.generate or self.edit) and not self.image_model:
            raise ValueError("Responses 生图需要明确指定图片工具模型")
        keys = [(s.operation, s.size, s.quality) for s in self.specs]
        if len(keys) != len(set(keys)):
            raise ValueError("图片规格重复")
        # 没有规格矩阵时使用 default_size/default_quality，即简单的按张计费模式。
        # 启用能力的销售价和成本价只从 CatalogModel 读取，避免映射重复定价。
        for operation, enabled in (("generate", self.generate), ("edit", self.edit)):
            size, quality = self.default_for(operation)
            operation_specs = [spec for spec in self.specs if spec.operation == operation]
            if enabled and operation_specs and (operation, size, quality) not in keys:
                raise ValueError("图片默认规格必须属于已配置的可用规格")
        if self.protocol in ("responses", "gemini") and self.max_count != 1:
            raise ValueError("原生图片任务每次生成一张图片")
        from app.images.presets import validate
        validate(self)
        return self

    def default_for(self, operation):
        choice = self.defaults.get(operation)
        return (choice.size, choice.quality) if choice else (self.default_size, self.default_quality)


class ImageDefault(BaseModel):
    model_config = ConfigDict(extra="forbid")
    size: str = Field(min_length=1, max_length=40, pattern=r"^[A-Za-z0-9_:.-]+$")
    quality: str = Field(min_length=1, max_length=40, pattern=r"^[A-Za-z0-9_.-]+$")


def effective_image_config(mapping):
    """空线路动态继承。手动线路保留协议和本地限制，只开放双方均支持的组合。"""
    standard = (getattr(mapping.catalog_model, "technical_parameters", None) or {}).get("image_config")
    local = mapping.image_config or {}
    if not standard or not local:
        return local or standard or {}
    base = ImageConfig.model_validate(standard)
    try:
        line = ImageConfig.model_validate(local)
    except ValueError:
        return {}
    for op in ("generate", "edit"):
        if not getattr(base, op) or not getattr(line, op):
            continue
        allowed = {(s.size, s.quality) for s in base.specs if s.operation == op} or {base.default_for(op)}
        line.specs = [s for s in line.specs if s.operation != op or (s.size, s.quality) in allowed]
        if line.default_for(op) not in allowed:
            remaining = [s for s in line.specs if s.operation == op]
            if not remaining:
                setattr(line, op, False)
                continue
            selected = next((s for s in remaining if (s.size, s.quality) == base.default_for(op)), remaining[0])
            line.defaults[op] = ImageDefault(size=selected.size, quality=selected.quality)
    line.max_count = min(base.max_count, line.max_count)
    line.max_references = min(base.max_references, line.max_references)
    return line.model_dump(mode="json")


ImageConfig.model_rebuild()
