"""验证作品目标定位与回执边界，不调用外部服务。"""
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.agent.tool_result_events import build_tool_result
from app.conversations.messages import resolve_work_reference
from app.conversations.schemas import TurnRequest, SteerRequest
from app.models import AudioTask, AudioVoice, AudioWork


def test_voice_design_draft_round_trip():
    ref = dict(kind="audio_creation", mode="声音设计", draft_id=str(uuid4()))
    turn = TurnRequest(query="写一段音色描述", request_id=uuid4(), model_id=uuid4(), work_reference=ref)
    with Session(create_engine("sqlite://")) as db:
        assert resolve_work_reference(db, SimpleNamespace(user_id=uuid4()), turn.work_reference) == ref


def test_audio_creation_rechecks_voice_owner_without_a_work():
    engine = create_engine("sqlite://")
    AudioVoice.__table__.create(engine)
    uid = uuid4()
    ref = dict(kind="audio_creation", mode="文字配音", voice_id="private")
    turn = TurnRequest(query="写开场", request_id=uuid4(), model_id=uuid4(), work_reference=ref)
    with Session(engine) as db:
        db.add(AudioVoice(account_id=uid, name="旁白", kind="design", voice_key="private", settings={}))
        db.commit()
        for value in (ref, turn.work_reference):
            assert resolve_work_reference(db, SimpleNamespace(user_id=uid), value) == ref
            with pytest.raises(HTTPException) as error:
                resolve_work_reference(db, SimpleNamespace(user_id=uuid4()), value)
            assert error.value.status_code == 404


def test_reference_is_scoped_and_versioned():
    engine = create_engine("sqlite://")
    AudioWork.__table__.create(engine)
    AudioTask.__table__.create(engine)
    uid, key = uuid4(), uuid4()
    access = SimpleNamespace(user_id=uid)
    ref = dict(kind="audio", work_id=str(key), version=2, segment="intro", start=1, end=3)
    initial = TurnRequest(query="修改", request_id=uuid4(), model_id=uuid4(), work_reference=ref)
    steer = SteerRequest(text="补充", message_id=uuid4(), work_reference=ref)
    with Session(engine) as db:
        db.add(AudioWork(id=key, account_id=uid, title="草稿", version=2,
                         segments={"intro": {"text": "一🎵三"}}))
        db.commit()
        for value in (initial.work_reference, steer.work_reference, ref):
            assert resolve_work_reference(db, access, value) == ref
        for owner, parent, segment, status in (
            (uid, key, "intro", 200), (uuid4(), key, "intro", 404),
            (uid, uuid4(), "intro", 409), (uid, key, "other", 409),
        ):
            task = AudioTask(account_id=owner, work_id=parent, request_key=str(uuid4()),
                             request={"segment": segment}, status="completed", digest="test")
            db.add(task)
            db.flush()
            target = ref | {"task_id": str(task.id)}
            if status == 200:
                assert resolve_work_reference(db, access, target) == target
            else:
                with pytest.raises(HTTPException) as mismatch:
                    resolve_work_reference(db, access, target)
                assert mismatch.value.status_code == status
        with pytest.raises(HTTPException) as denied:
            resolve_work_reference(db, SimpleNamespace(user_id=uuid4()), ref)
        assert denied.value.status_code == 404
        for invalid in (dict(version=1), dict(segment="other"), dict(end=4), dict(start=3)):
            with pytest.raises(HTTPException) as stale:
                resolve_work_reference(db, access, ref | invalid)
            assert stale.value.status_code == 409
        db.delete(db.get(AudioWork, key))
        db.commit()
        with pytest.raises(HTTPException) as deleted:
            resolve_work_reference(db, access, ref)
        assert deleted.value.status_code == 404


def test_only_completed_edits_publish_changes():
    change = {"kind": "audio", "work_id": str(uuid4()), "version": 3, "segment": "intro"}
    for name in ("inspect_audio", "submit_audio", "edit_audio_segment", "save_audio_script"):
        call = SimpleNamespace(name=name, id="test")
        record, event = build_tool_result(call, {"work_change": change}, label="音频", kind="tool", activity={})
        assert record.get("work_change") == event.get("work_change") == (
            change if name in ("edit_audio_segment", "save_audio_script") else None)


def test_submission_only_exposes_task_locator():
    task = {"work_id": str(uuid4()), "task_id": str(uuid4())}
    call = SimpleNamespace(name="submit_audio", id="test")
    _, event = build_tool_result(call, {**task, "status": "queued", "request": {"text": "文稿"}},
                                 label="音频", kind="tool", activity={})
    assert event["work_candidate"] == {"kind": "audio", **task}
    assert "work_change" not in event
