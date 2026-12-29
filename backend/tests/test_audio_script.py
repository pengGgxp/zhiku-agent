"""文稿编辑不调用模型，采用和撤销不改动其他段。"""
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.audio.records import Edit, Script, edit, save_script
from app.models import AudioTask, AudioWork


def test_script_choices_and_stale_save():
    engine = create_engine("sqlite://")
    AudioWork.__table__.create(engine)
    AudioTask.__table__.create(engine)
    uid = uuid4()
    with Session(engine) as db:
        rows = [dict(segment=str(i), role=role, text=f"句子{i}", voice_id=role, rate=1.2)
                for i, role in enumerate(["小明", "小红", "小明"])]
        first = save_script(db, uid, Script(lines=rows))
        key = first["work_id"]
        patch = Script(work_id=key, version=first["version"], lines=[{**rows[1], "text": "修改"}])
        second = save_script(db, uid, patch, "agent")
        with pytest.raises(HTTPException) as conflict:
            save_script(db, uid, patch)
        assert conflict.value.status_code == 409
        assert second["tasks"] == []
        previous = None
        for i in range(2):
            take = AudioTask(account_id=uid, work_id=patch.work_id, status="completed", request_key=str(i),
                             digest="test", request={"segment": "1"}, object_key=str(i))
            db.add(take)
            db.commit()
            previous = second["segments"]["1"]["candidate_id"]
            second = edit(db, uid, Edit(work_id=key, version=second["version"], segment="1",
                                        text="修改", candidate_id=take.id))
        undone = edit(db, uid, Edit(work_id=key, version=second["version"], segment="1", text="", undo=True))
        assert undone["segments"]["1"]["candidate_id"] == previous
        assert undone["segments"]["1"]["text"] == "修改"
        for segment in ("0", "2"):
            assert undone["segments"][segment] == first["segments"][segment]
