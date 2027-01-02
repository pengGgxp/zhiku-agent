"""显式装配业务工具，名称、说明和执行入口只声明一次。"""
from dataclasses import dataclass
from typing import Callable

from fastapi import HTTPException
from pydantic import BaseModel, ValidationError

from app.agent.tool_errors import public_error


@dataclass(frozen=True)
class BusinessTool:
    name: str
    label: str
    description: str
    inputs: type[BaseModel]
    handler: Callable
    parameters: dict | None = None

    def definition(self):
        return {"type": "function", "function": {"name": self.name, "description": self.description,
                "parameters": self.parameters or self.inputs.model_json_schema()}}

    def invoke(self, runtime, arguments, **execution):
        try:
            payload = self.inputs.model_validate(arguments)
        except ValidationError:
            return {"error": "请检查工具参数", "error_code": "invalid_arguments"}
        with runtime.factory() as db:
            access = runtime.access.revalidate(db)
            try:
                return self.handler(db, access, payload, runtime=runtime, **execution)
            except HTTPException as exc:
                return {"error": public_error(exc.detail), "status_code": exc.status_code}


def collect(db, access):
    """只向当前会话注册业务域明确发布的能力。"""
    from app.images.tools import declarations
    from app.audio.tools import declarations as audio_declarations
    from app.videos.tools import declarations as videos

    from app.workbench.registry import declarations as workbench

    result = {}
    for provider in (declarations, audio_declarations, videos, workbench):
        for tool in provider(db, access):
            if tool.name in result:
                raise ValueError(f"业务工具名称重复：{tool.name}")
            result[tool.name] = tool
    return result
