"""音频沿用片段和声音的领域校验。"""
from fastapi import HTTPException

from app.workbench.contracts import Collaboration
from .records import resolve_reference


def suggestion(reference, text):
    if reference.get("mode") == "声音设计" and len(text) > 500:
        raise HTTPException(422, "声音描述不能超过 500 字")
    return text


adapter = Collaboration("audio", lambda db, access, value: resolve_reference(db, access.user_id, value),
    change_tools=("edit_audio_segment", "save_audio_script"),
    candidate_tools=("submit_audio", "control_audio", "inspect_audio"), suggestion=suggestion)
