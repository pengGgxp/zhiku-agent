from datetime import timedelta
from decimal import Decimal
from uuid import UUID, uuid4

from sqlalchemy import select

from app.models import ImageModelOption, ImageTask, UserCreditAccount
from test_auth import register
from test_image_tasks import configure, png
from test_resources import resource_store, upload


def test_studio_confirm_and_replay(accounts, monkeypatch):
    client, db, identity = configure(accounts, monkeypatch)
    account = db.get(UserCreditAccount, UUID(identity["user"]["id"]))
    before = account.balance
    base = '/image-studio'
    models = client.get(base + '/models').json()['models']
    model = next(item for item in models if item['operation'] == 'generate')
    spec = model['specs'][0]
    body = dict(model_id=model['model_id'], count=1,
                size=spec['size'], quality=spec['quality'])
    quote = client.post(base + '/quote', json={"items": [body] * 8})
    assert quote.status_code == 200, quote.text
    assert quote.json() == {"total_credits": "26", "credits": ["3.25"] * 8}
    batch = dict(idempotency_key=str(uuid4()), items=[dict(body, prompt=f"水彩{i}", confirmed_credits="3.25") for i in range(8)])
    batch["items"][-1]["confirmed_credits"] = "900"
    assert client.post(base + '/tasks', json=batch).status_code == 409
    assert db.scalar(select(ImageTask)) is None
    assert account.balance == before
    batch["items"][-1]["confirmed_credits"] = "3.25"
    account.balance = Decimal("25")
    db.commit()
    assert client.post(base + '/tasks', json=batch).status_code == 402
    assert account.balance == 25 and db.scalar(select(ImageTask)) is None
    account.balance = before
    db.commit()
    result = client.post(base + '/tasks', json=batch)
    assert result.status_code == 202, result.text
    assert client.post(base + '/tasks', json=batch).json() == result.json()
    assert len({item["task_id"] for item in result.json()}) == 8
    assert account.balance == before - 26
    assert client.get(f"{base}/batches/{batch['idempotency_key']}").json() == result.json()
    queued = db.scalar(select(ImageTask))
    queued.updated_at -= timedelta(minutes=2)
    db.commit()
    dispatched = []
    monkeypatch.setattr("app.images.tasks.dispatch", dispatched.append)
    for _ in range(2):
        assert client.get(f"{base}/batches/{batch['idempotency_key']}").status_code == 200
    assert dispatched == [queued.id]
    client.post(f"/image-tasks/{result.json()[2]['task_id']}/cancel")
    assert account.balance == before - Decimal("22.75")
    option = db.scalar(select(ImageModelOption).where(ImageModelOption.operation == 'generate'))
    option.user_selectable = False
    db.commit()
    assert all(m['operation'] != 'generate' for m in client.get(base + '/models').json()['models'])
    batch['idempotency_key'] = str(uuid4())
    assert client.post(base + '/tasks', json=batch).status_code == 403
    assert client.post('/image-tasks', json=dict(body, prompt="图", idempotency_key=str(uuid4()))).status_code == 403
    assert client.post(base + '/quote', json={"items": [body]}).status_code == 403


def test_studio_reference_limits_and_access(accounts, monkeypatch, resource_store):
    client, db, identity = configure(accounts, monkeypatch, config={"edit": True, "max_references": 2, "max_count": 2})
    other = accounts[0][1]
    register(other, "other@example.com")
    model, = client.get("/image-studio/models").json()["models"]
    spec, = model["specs"]
    assert spec["max_references"] == 2
    refs = [{"id": upload(client, f"{i}.png", png())["id"], "version": 1} for i in range(3)]
    body = dict(model_id=model["model_id"], size=spec["size"], quality=spec["quality"], count=2, references=refs)
    assert client.post("/image-studio/quote", json={"items": [body]}).status_code == 422
    body["references"] = refs[:2]
    assert client.post("/image-studio/quote", json={"items": [body]}).json()["total_credits"] == "6.5"
    key = str(uuid4())
    batch = dict(idempotency_key=key, items=[dict(body, prompt="组合", confirmed_credits="6.5")])
    assert other.post("/image-studio/tasks", json=batch).status_code in (403, 404)
    assert db.scalar(select(ImageTask)) is None
    result = client.post("/image-studio/tasks", json=batch)
    assert result.status_code == 202, result.text
    assert db.scalar(select(ImageTask)).payload["operation"] == "edit"
    assert other.get(f"/image-studio/batches/{key}").status_code == 404
    batch["items"][0]["prompt"] = "修改"
    assert client.post("/image-studio/tasks", json=batch).status_code == 409
