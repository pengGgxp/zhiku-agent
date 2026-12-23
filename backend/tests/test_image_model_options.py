from test_image_tasks import configure


def test_admin_image_options(accounts, monkeypatch):
    client, _, _ = configure(accounts, monkeypatch)
    path = "/site/admin/image-models/options"
    data = client.get(path).json()
    assert data["version"] == 1
    assert {item["operation"] for item in data["options"]} == {"generate", "edit"}
    for item in data["options"]:
        assert item.pop("model_name") == "Test images"
        assert "image_generation" in item.pop("capabilities")
        assert item.pop("image_config")["default_size"] == "1024x1024"
    first = data["options"][0]
    assert client.put(path, json={**data, "options": [first, first]}).status_code == 422
    first["enabled"] = False
    assert client.put(path, json=data).status_code == 422
    first.update(enabled=True, agent_selectable=False, description="  测试  ", sort_order=3)
    saved = client.put(path, json=data)
    assert saved.status_code == 200, saved.text
    assert saved.json()["version"] == 2
    assert saved.json()["options"][0]["description"] == "测试"
    assert not saved.json()["options"][0]["agent_selectable"]
    assert client.put(path, json=data).status_code == 409
    assert client.put("/site/admin/image-models", json={"version": 1, "edit_model_id": None}).status_code == 409
