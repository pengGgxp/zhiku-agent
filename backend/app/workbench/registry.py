"""显式装配领域适配器；独立于聊天和文件存储。"""
from functools import cache

from .contracts import Collaboration, Suggestion, propose
from .works import Prompt


@cache
def editors():
    from app.images.workbench import editor as image
    from app.videos.workbench import editor as video
    return {item.kind: item for item in (image, video)}


@cache
def adapters():
    from app.audio.workbench import adapter as audio
    return {audio.kind: audio, **{kind: Collaboration(kind, editor.resolve,
        change_tools=(f"edit_{kind}_work_prompt",),
        candidate_tools=editor.candidate_tools, suggestion=editor.suggestion,
        draft_change_tools=(f"edit_{kind}_creation_prompt",))
        for kind, editor in editors().items()}}


def declarations(db, access):
    from app.integrations.business_tools import BusinessTool
    yield BusinessTool("suggest_workbench_draft", "提供草稿建议",
        "仅对本条消息引用的未保存草稿提供可直接采用的文本，用户自行决定是否采用。不生成、不保存。", Suggestion, propose)
    for kind, editor in editors().items():
        yield BusinessTool(f"edit_{kind}_work_prompt", f"修改{editor.label}作品提示词",
            f"仅在明确要求时修改本条消息引用的已保存{editor.label}作品的提示词，不生成、不扣费。",
            Prompt, editor.edit_prompt)
        yield BusinessTool(f"edit_{kind}_creation_prompt", f"修改{editor.label}草稿提示词",
            f"仅在明确要求时修改本条消息引用的未保存{editor.label}草稿提示词，不生成、不扣费。"
            "用户要求讨论或提供方案时不要调用此工具。",
            Prompt, editor.edit_creation_prompt)
