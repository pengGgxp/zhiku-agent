from uuid import uuid4

from sqlalchemy import select

from app.models import ImageModelOption, ImageTask
from test_auth import register
from test_image_tasks import configure, png
from test_resources import resource_store, upload


def test_studio_confirm_and_replay(accounts, monkeypatch):
    client, db, _ = configure(accounts, monkeypatch)
    base = '/image-studio'
    models = client.get(base + '/models').json()['models']
    model = next(item for item in models if item['operation'] == 'generate')
    spec = model['specs'][0]
    body = dict(model_id=model['model_id'], count=1,
                size=spec['size'], quality=spec['quality'])
    quote = client.post(base + '/quote', json=body)
    assert quote.status_code == 200, quote.text
    assert quote.json()['total_credits'] == '3.25'
    body.update(prompt='水彩', idempotency_key=str(uuid4()), confirmed_credits='900')
    assert client.post(base + '/tasks', json=body).status_code == 409
    assert db.scalar(select(ImageTask)) is None
    body['confirmed_credits'] = quote.json()['total_credits']
    result = client.post(base + '/tasks', json=body)
    assert result.status_code == 202, result.text
    assert client.post(base + '/tasks', json=body).json() == result.json()
    assert len(db.scalars(select(ImageTask)).all()) == 1
    option = db.scalar(select(ImageModelOption).where(ImageModelOption.operation == 'generate'))
    option.user_selectable = False
    db.commit()
    assert all(m['operation'] != 'generate' for m in client.get(base + '/models').json()['models'])
    body['idempotency_key'] = str(uuid4())
    assert client.post(base + '/tasks', json=body).status_code == 403
    del body['confirmed_credits']
    assert client.post('/image-tasks', json=body).status_code == 403
    del body['idempotency_key']
    del body['prompt']
    assert client.post(base + '/quote', json=body).status_code == 403


def test_studio_reference_limits_and_access(accounts, monkeypatch, resource_store):
    client, db, identity = configure(accounts, monkeypatch, config={"edit": True, "max_references": 2, "max_count": 2})
    other = accounts[0][1]
    register(other, "other@example.com")
    model, = client.get("/image-studio/models").json()["models"]
    spec, = model["specs"]
    assert spec["max_references"] == 2
    refs = [{"id": upload(client, f"{i}.png", png())["id"], "version": 1} for i in range(3)]
    body = dict(model_id=model["model_id"], size=spec["size"], quality=spec["quality"], count=2, references=refs)
    assert client.post("/image-studio/quote", json=body).status_code == 422
    body["references"] = refs[:2]
    assert client.post("/image-studio/quote", json=body).json()["total_credits"] == "6.5"
    key = str(uuid4())
    body.update(prompt="组合", idempotency_key=key, confirmed_credits="6.5")
    assert other.post("/image-studio/tasks", json=body).status_code in (403, 404)
    assert db.scalar(select(ImageTask)) is None
    result = client.post("/image-studio/tasks", json=body)
    assert result.status_code == 202, result.text
    assert db.scalar(select(ImageTask)).payload["operation"] == "edit"
    assert other.get(f"/image-tasks/by-request/{key}").status_code == 404
    assert client.post("/image-studio/tasks", json={**body, "prompt": "修改"}).status_code == 409
