"""视频项目的用户交接、版本冲突与资源隔离。"""
from types import SimpleNamespace
from sqlalchemy.orm import sessionmaker

from app.integrations.business_tools import collect
from test_auth import register
from test_resources import access_for, resource_store, upload


def test_video_handoff(accounts, resource_store):
    clients, db = accounts
    owner, other = clients[:2]
    register(owner)
    register(other, "other-video@example.com")
    path = "/video-projects/demo"
    document = {"id": "demo", "name": "分镜", "timeline": {
        "tracks": [{"id": "v1", "locked": False, "kind": "video"}],
        "items": [{"id": "a", "trackId": "v1", "from": 0, "durationInFrames": 90, "type": "image"},
                  {"id": "b", "trackId": "v1", "from": 90, "durationInFrames": 90, "type": "image"}]}}
    body = {"document": document, "revision": 0}
    assert owner.put(path, json=body).json() == {"revision": 1}
    assert owner.put(path, json=body).json() == {"revision": 1}
    assert other.get(path).status_code == 404
    assert other.get("/video-projects").json() == []
    ref = upload(other)
    assert owner.put(path + "/originals/a", json=ref).status_code == 409
    ref = upload(owner)
    assert owner.put(path + "/originals/a", json=ref).status_code == 200
    assert owner.put(path + "/originals/a", json={**ref, "revision": "expired"}).status_code == 409
    actor = access_for(owner, db)
    runtime = SimpleNamespace(factory=sessionmaker(bind=db.get_bind()), access=actor)
    registry = collect(db, actor)
    tool = registry["arrange_video_clips"]
    change = {"project_id": "demo", "revision": 1, "positions": [{"clip_id": "a", "start_frame": 90}]}
    assert tool.invoke(runtime, change)["status_code"] == 409
    change["positions"].append({"clip_id": "b", "start_frame": 0})
    assert tool.invoke(runtime, change) == {"revision": 2}
    assert tool.invoke(runtime, change)["status_code"] == 409
    assert owner.put(path, json={**body, "revision": 1}).status_code == 409
    saved = owner.get(path).json()
    assert [item["from"] for item in saved["document"]["timeline"]["items"]] == [90, 0]
    assert saved["originals"]["a"]["id"] == ref["id"]
