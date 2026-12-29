"""在隔离数据库中验证业务文件隔离、回滚和清理。"""
import io
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.files import business, quotas
from app.identity.account_cleanup import cleanup_suspended_accounts
from app.infra import storage
from app.models import AccountCleanupObject, User
from app.operations.migrate_storage import manifest
from test_auth_postgres import auth_postgres
from test_resources import resource_store


def test_private_files_and_recovery(auth_postgres, resource_store, monkeypatch):
    objects = {}
    monkeypatch.setattr(storage, "upload_fileobj", lambda stream, key, mime: objects.update({key: stream.read()}))
    monkeypatch.setattr(storage, "download_fileobj", lambda key: io.BytesIO(objects[key]))
    with Session(auth_postgres, expire_on_commit=False) as db, Session(auth_postgres) as worker:
        user = User(email=f"{uuid4()}@example.com", name="测试", password_hash=None)
        db.add(user)
        db.commit()
        uid = user.id
        first = business.put(db, uid, "audio", b"sample", "audio/wav").object_key
        cleanup_suspended_accounts(worker, delete_object=objects.pop)
        assert first in objects
        db.rollback()
        cleanup_suspended_accounts(worker, delete_object=objects.pop)
        assert first not in objects

        keys = [business.put(db, uid, domain, b"sample", "audio/wav").object_key
                for domain in ("audio", "other")]
        db.commit()
        assert keys[0] != keys[1] and quotas.inventory(db, uid)["used_bytes"] == 12
        assert all(key in manifest(db) for key in keys)
        for owner, domain in ((uuid4(), "audio"), (uid, "other")):
            with pytest.raises(HTTPException) as error:
                business.read(db, owner, domain, keys[0], limit=6)
            assert error.value.status_code == 404
        objects[keys[0]] = b"broken"
        with pytest.raises(HTTPException) as error:
            business.read(db, uid, "audio", keys[0], limit=6)
        assert error.value.status_code == 409
        business.release(db, uid, "audio", keys[:1])
        db.commit()
        monkeypatch.setattr(storage, "delete_object", lambda key: (_ for _ in ()).throw(OSError()))
        business.cleanup(db, keys[:1])
        assert db.get(AccountCleanupObject, keys[0])
        cleanup_suspended_accounts(worker, delete_object=objects.pop)
        assert list(objects) == keys[1:]
        assert quotas.inventory(db, uid)["used_bytes"] == 6
        user.is_suspended = True
        db.commit()
        cleanup_suspended_accounts(worker, delete_object=objects.pop)
        assert not objects
