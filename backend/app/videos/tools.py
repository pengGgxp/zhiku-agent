from uuid import UUID

from pydantic import BaseModel

from app.integrations.business_tools import BusinessTool
from . import service


class Models(BaseModel):
    pass


class Status(BaseModel):
    task_id: UUID


def submit(db, access, payload, *, runtime, agent_tool_execution_id=None, check_active=None, **_):
    if not runtime.request_id or not agent_tool_execution_id:
        return {"error": "请从会话发起视频生成"}
    if check_active:
        check_active()
    from app.workbench.contracts import generation_target
    target = generation_target(db, access, runtime, agent_tool_execution_id, "video")
    return service.create(db, access, payload, f"agent:{agent_tool_execution_id}",
                          agent_tool_execution_id, runtime.request_id, target=target)


def declarations(db, access):
    if not service.models(db, access)["models"]:
        return
    yield BusinessTool("video_studio_models", "查询视频模型",
                       "从同一条 specs 选择 size 和 seconds。首帧用 first_frame，作为创作素材的图片用 reference_image；仅选对应字段为真的组合。", Models,
                       lambda db, access, payload, **_: service.models(db, access))
    yield BusinessTool("quote_video", "查询视频报价", "按模型、时长和尺寸报价；编辑只传模型和原片。", service.Options,
                       service.quote)
    yield BusinessTool("create_video", "提交视频任务",
                       "仅在用户明确要求生成或编辑并确认报价后提交。confirmed_credits 必须使用报价结果。"
                       "返回任务编号和工作台入口，异步执行，禁止重复提交。", service.Submission, submit)
    yield BusinessTool("video_status", "查询视频进度", "查询已提交的视频任务及结果文件。", Status,
                       lambda db, access, payload, **_: service.read(service.owned(db, access, payload.task_id)))
