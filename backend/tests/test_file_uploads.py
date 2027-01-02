from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.conversations import attachments
from app.files import quotas, uploads
from app.identity.auth import now
from app.models import ChatAttachment, WorkspaceFile, WorkspaceFileVersion
from app.storage_models import FileUpload, StorageQuotaSettings
from test_auth import register
from test_auth_postgres import auth_postgres
from test_cloud_computer_mount import MemoryMount
from test_resources import access_for
from test_skill_uploads import MultipartStore


class Store(MultipartStore, MemoryMount):
    head = MemoryMount.head

    def __init__(self):
        super().__init__()
        self.copies = []


@pytest.fixture
def store(monkeypatch):
    store = Store()
    monkeypatch.setattr("app.files.shared.backend", lambda db: store)
    return store


def payload(**changes):
    return dict({"request_id": str(uuid4()), "source": "resource_upload",
                 "filename": "a.txt", "size_bytes": 5}, **changes)


def test_site_upload_limit_is_separate_from_free_quota(accounts, store):
    from app.models import User

    (owner, *_), db = accounts
    identity = register(owner)
    db.get(User, UUID(identity["user"]["id"])).is_site_admin = True
    db.commit()
    path = "/site/admin/storage/quotas"
    config = owner.get(path).json()
    assert config["upload_limit_bytes"] == 5120 * quotas.MIB
    config["upload_limit_bytes"] = quotas.MIB
    saved = owner.put(path, json=config)
    assert saved.status_code == 200, saved.text
    assert saved.json()["free_storage_bytes"] == 512 * quotas.MIB
    for source in ("chat_upload", "resource_upload"):
        response = owner.post("/file-uploads", json=payload(source=source, size_bytes=quotas.MIB + 1))
        assert response.status_code == 413
    assert not store.pending


def test_large_copy_uses_guarded_ranges():
    from types import SimpleNamespace
    from app.infra.oss_storage import OssStorage

    storage = object.__new__(OssStorage)
    storage.bucket = "test"
    calls = []
    storage.head = lambda key: {"Content-Length": 5 * quotas.GIB, "ETag": "version", "Content-Type": "video/mp4"}

    def capture(operation, request):
        calls.append((operation, request))
        return SimpleNamespace(upload_id="upload", etag="part")

    storage._request = capture
    storage.copy("testing/215/from", "testing/215/to", create=True)
    parts = [request for operation, request in calls if operation == "upload_part_copy"]
    assert len(parts) == 40
    assert all(part.if_match == "version" for part in parts)
    assert parts[0].source_range == "bytes=0-134217727"
    assert parts[-1].source_range.endswith("-5368709119")
    assert calls[-1][1].forbid_overwrite


@pytest.mark.parametrize("source", ["resource_upload", "chat_upload"])
def test_resume_and_publish_once(accounts, store, source):
    (owner, other, _), db = accounts
    register(owner)
    register(other, "other@example.org")
    data = payload(source=source)
    root = f"/file-uploads/{data['request_id']}"
    assert owner.post("/file-uploads", json=data).json()["parts"] == []
    row = db.get(FileUpload, UUID(data["request_id"]))
    assert other.post(root + "/parts/1").status_code == 404
    assert other.get(root).status_code == 404
    assert owner.get(root).json() == {"state": "uploading", "result": None}
    assert other.post(root + "/complete").status_code == 404
    assert other.delete(root).status_code == 404
    assert owner.post(root + "/parts/2").status_code == 422
    assert owner.post(root + "/parts/1").status_code == 200
    assert owner.post(root + "/complete").status_code == 409
    assert quotas.inventory(db, row.account_id)["used_bytes"] == 0
    store.upload_part(row.object_key, row.multipart_id, 1, b"hello")
    assert owner.post("/file-uploads", json=data).json()["parts"] == [1]
    assert quotas.inventory(db, row.account_id)["used_bytes"] == 5
    response = owner.post(root + "/complete")
    assert response.status_code == 200, response.text
    assert owner.post(root + "/complete").json() == response.json()
    assert owner.get(root).json() == {"state": "completed", "result": response.json()}
    assert owner.post("/file-uploads", json=data).json()["result"] == response.json()
    assert quotas.inventory(db, row.account_id)["used_bytes"] == 5
    assert len(store.objects) == 1
    if source == "chat_upload":
        assert db.scalar(select(ChatAttachment)).text_content == "hello"
        assert owner.post(f"/resources/{response.json()['resource_id']}/attachment").json()["id"] == response.json()["id"]
    else:
        assert owner.post("/file-uploads", json=payload()).status_code == 409
        replace = payload(conflict="replace", revision=response.json()["revision"], size_bytes=9)
        assert owner.post("/file-uploads", json=replace).status_code == 200
        assert quotas.inventory(db, row.account_id)["breakdown"]["reserved"] == 4
        store.objects[next(iter(store.objects))] = b"newer"
        assert owner.post(f"/file-uploads/{replace['request_id']}/complete").status_code == 409
        assert list(store.objects.values()) == [b"newer"]


def test_concurrent_quota_and_cleanup(accounts, store):
    (owner, *_), db = accounts
    register(owner)
    access = access_for(owner, db)
    db.commit()

    def reserve(_):
        with Session(db.bind) as session:
            try:
                return uploads.start(uploads.UploadInput(**payload(size_bytes=400 * quotas.MIB)), session, access)["id"]
            except HTTPException as error:
                assert error.status_code == 413

    with ThreadPoolExecutor(2) as pool:
        ids = list(filter(None, pool.map(reserve, range(2))))
    assert len(ids) == 1
    assert owner.delete(f"/file-uploads/{ids[0]}").status_code == 204
    assert not store.pending
    identifier = reserve(0)
    row = db.get(FileUpload, UUID(identifier))
    row.expires_at = now() - timedelta(seconds=1)
    db.commit()
    assert quotas.inventory(db, access.user_id)["used_bytes"] == 0
    uploads.cleanup_uploads(db)
    assert not store.pending


def test_large_reference_does_not_read_or_charge_twice(accounts, store, monkeypatch):
    (owner, *_), db = accounts
    register(owner)
    access = access_for(owner, db)
    size = 5 * quotas.GIB
    db.add(StorageQuotaSettings(id=1, free_storage_bytes=size))
    db.commit()
    assert owner.post("/file-uploads", json=payload(size_bytes=size + 1)).status_code == 413
    data = payload(filename="large.pdf", size_bytes=size, source="chat_upload")
    assert owner.post("/file-uploads", json=data).status_code == 200
    row = db.get(FileUpload, UUID(data["request_id"]))
    store.objects[row.object_key] = b"metadata"
    monkeypatch.setattr(store, "head", lambda key: {"Content-Length": size, "ETag": "large"} if key in store.objects else None)
    monkeypatch.setattr(store, "download", lambda key: pytest.fail("不应下载大文件"))
    response = owner.post(f"/file-uploads/{row.id}/complete")
    assert response.status_code == 200, response.text
    item = response.json()
    assert item["reference_only"]
    assert owner.post(f"/resources/{item['resource_id']}/attachment").json()["id"] == item["id"]
    for model in (WorkspaceFile, WorkspaceFileVersion, ChatAttachment):
        assert db.scalar(select(model.size_bytes)) == size
    rows = attachments.select_attachments(db, access, [UUID(item["id"])])
    content = attachments.user_content("", rows, attachments.attachment_manifest(rows, None))
    assert len(content) == 1 and content[0]["type"] == "text"
    assert item["resource_id"] in content[0]["text"]


def test_postgres_bigint_and_duplicate_completion(auth_postgres, store, monkeypatch):
    from app.identity.auth import Access
    from app.models import User
    from app.storage_models import StorageEntitlement

    size = 5 * quotas.GIB
    with Session(auth_postgres) as db:
        user = User(email=f"upload-{uuid4()}@example.org", name="测试上传")
        db.add(user)
        db.flush()
        access = Access(user.id, "")
        db.add(StorageEntitlement(account_id=user.id, kind="grant", request_key=str(uuid4()), name="测试",
            storage_bytes=size, expires_at=now() + timedelta(days=1)))
        db.commit()
        data = uploads.UploadInput(**payload(filename="large.pdf", size_bytes=size, source="chat_upload"))
        uploads.start(data, db, access)
        row = db.get(FileUpload, data.request_id)
        assert row.reserved_bytes == size
        store.objects[row.object_key] = b"metadata"
    monkeypatch.setattr(store, "head", lambda key: {"Content-Length": size, "ETag": "large"} if key in store.objects else None)

    def finish(_):
        with Session(auth_postgres, autoflush=False) as db:
            return uploads.complete(data.request_id, db, access)

    with ThreadPoolExecutor(2) as pool:
        first, second = pool.map(finish, range(2))
    assert first == second
    with Session(auth_postgres) as db:
        for model in (WorkspaceFile, WorkspaceFileVersion, ChatAttachment):
            assert db.scalars(select(model.size_bytes).where(model.account_id == access.user_id)).all() == [size]

@pytest.mark.parametrize("kind", ["image", "video"])
def test_private_media_upload_and_release(accounts, store, kind, monkeypatch):
    (owner, other, _), db = accounts
    register(owner)
    register(other, "peer@example.org")
    monkeypatch.setattr("app.infra.storage.delete_object", store.delete)
    store.read_url = lambda *_a, **_kw: "https://example.invalid/local-test"
    data = payload(filename="frame.png", source=kind + "_asset")
    root = f"/file-uploads/{data['request_id']}"
    assert owner.post("/file-uploads", json=data).is_success
    row = db.get(FileUpload, UUID(data["request_id"]))
    store.upload_part(row.object_key, row.multipart_id, 1, b"hello")
    file = owner.post(root + "/complete").json()
    assert owner.get(root).json()["state"] == "sealed"
    assert other.get(file["download_url"]).status_code == 404
    assert file["revision"].startswith(f"wb:{kind}:")
    ref = {k: file[k] for k in ("id", "version", "revision")}
    state = {"prompt": ""}
    if kind == "image":
        state["refs"] = [dict(ref, name="frame.png")]
    else:
        state["assets"] = {"首帧": dict(ref, path="frame.png", content_type="image/png")}
    base = f"/workbench/{kind}/works"
    work = owner.post(base, json={"title": "草稿", "state": state})
    assert work.status_code == 201, work.text
    assert owner.get(root).json()["state"] == "completed"
    assert quotas.inventory(db, row.account_id)["used_bytes"] == 5
    assert db.scalar(select(WorkspaceFile)) is None
    url = file["download_url"].replace("/download", "/preview-access")
    assert owner.post(url, json={"file_revision": file["revision"]}).is_success
    assert owner.post(url, json={"file_revision": "old"}).status_code == 409
    assert owner.delete(f"{base}/{work.json()['work_id']}?version=1").is_success
    assert not store.objects
