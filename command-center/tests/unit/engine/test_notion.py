import os

import httpx
import pytest


def test_rate_and_endpoint(monkeypatch):  # N7-R13
    from cc_engine.domain.notion import Client, Pace, endpoint

    monkeypatch.setenv("CC_NOTION_API_BASE", "http://localhost:9900")
    monkeypatch.delenv("CC_ALLOW_FAKE_NOTION", raising=False)
    assert endpoint() == "https://api.notion.com"
    monkeypatch.setenv("CC_ALLOW_FAKE_NOTION", "1")
    assert endpoint() == "http://localhost:9900"
    times = []
    now = [0.0]

    def send(method, url, **kw):
        times.append(now[0])
        return httpx.Response(200, json={})

    pace = Pace(lambda: now[0], lambda delay: now.__setitem__(0, now[0] + delay))
    for _ in range(10):
        Client("example", send, pace).call("GET", "/users/me")
    assert all(t - times[i] >= 1 for i, t in enumerate(times[3:]))


@pytest.mark.parametrize("status", [429, 503, 0])
def test_backoff(status):  # N7-R9
    from cc_engine.domain.notion import Client, Failure, Pace, retry

    def send(*args, **kwargs):
        if not status:
            raise httpx.ReadTimeout("sensitive detail")
        return httpx.Response(status, headers={"Retry-After": "17"}, text="sensitive detail")

    with pytest.raises(Failure) as exc:
        Client("example", send, Pace()).call("POST", "/pages")
    assert "sensitive" not in str(exc.value)
    assert [retry(exc.value, i) for i in range(1, 9)] == ([17] * 7 if status == 429 else [1, 2, 4, 8, 16, 32, 64]) + [None]


def test_file_precedence(tmp_path, monkeypatch):  # N7-R4
    from cc_engine.domain.notion import credential

    monkeypatch.setenv("CC_SECRETS_DIR", str(tmp_path))
    path = tmp_path / "notion/token"
    path.parent.mkdir()
    value = os.urandom(16).hex()
    path.write_text(value)
    path.chmod(0o600)
    assert credential({"ciphertext": b"invalid"}) == ("file", value)


def test_registered_routes():  # N7-R1,R5,R6,R9,R10,R11,R12
    from cc_engine.api import p2_notion
    from cc_engine.config import Settings
    from fastapi import FastAPI

    app = FastAPI()
    p2_notion.register(app, Settings("", "", "", ""), "/api/v1")
    paths = app.openapi()["paths"]
    assert "put" in paths["/api/v1/integrations/notion/credential"]
    prefix = "/api/v1/projects/{project_id}/notion"
    assert "put" in paths[prefix]
    for action in ("preview", "archive"):
        assert "post" in paths[prefix + "/{kind}/{doc_id}/" + action]


def test_delivery_checkpoint_and_replace():  # N7-R6,R7,R10
    from uuid import uuid4

    from cc_engine.domain.notion import Client, Pace, deliver

    calls = []
    page, old = str(uuid4()), str(uuid4())

    def send(method, url, **kw):
        calls.append((method, url.split("/v1")[1], kw["json"]))
        return httpx.Response(200, json={"id": page, "results": [{"id": old}]})

    c = Client("example", send, Pace(lambda: 0, lambda _: None))
    payload = {"properties": {"title": {}}, "parent": {"page_id": str(uuid4())}, "batches": [[1], [2]]}
    saved = []
    deliver(c, payload, None, saved.append)
    assert saved == [page]
    assert calls == [
        ("POST", "/pages", {"properties": payload["properties"], "parent": payload["parent"], "children": [1]}),
        ("PATCH", f"/blocks/{page}/children", {"children": [2]}),
    ]
    calls.clear()
    deliver(c, payload, page, saved.append)
    assert calls[0] == ("PATCH", f"/pages/{page}", {"properties": payload["properties"]})
    assert ("DELETE", f"/blocks/{old}", None) in calls
    assert [b["children"] for _, _, b in calls if b and "children" in b] == [[1], [2]]


def test_refresh_preserves_other_authors_blocks():  # N7-R6
    from uuid import uuid4

    from cc_engine.domain.notion import Client, Pace, deliver

    page, bot, manual, owned = (str(uuid4()) for _ in range(4))
    deleted = []

    def send(method, url, **kwargs):
        if method == "DELETE":
            deleted.append(url.split("/")[-1])
        return httpx.Response(
            200, json={"created_by": {"id": bot}, "results": [{"id": manual, "created_by": {"id": str(uuid4())}}, {"id": owned, "created_by": {"id": bot}}]}
        )

    deliver(Client("example", send, Pace(lambda: 0, lambda _: None)), {"properties": {}, "batches": [[1]]}, page, lambda _: None)
    assert deleted == [owned]
