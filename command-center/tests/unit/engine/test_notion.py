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
    from cc_engine.domain.errors import ApiError

    path.chmod(0o640)
    assert credential(None) == ("file", value)
    path.chmod(0o601)
    with pytest.raises(ApiError):
        credential(None)


def test_registered_routes():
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


@pytest.mark.parametrize(
    "public,scheme,method,expected",
    [
        (None, "http", "PUT", 400),
        ("http://localhost:8080", "http", "PUT", 400),
        ("http://127.0.0.1", "http", "PUT", 400),
        ("https://cc.example", "http", "PUT", 403),
        ("https://cc.example", "https", "PUT", 400),
        ("https://cc.example", "http", "DELETE", 400),
        ("http://localhost.example", "http", "PUT", 403),
        (None, "https", "DELETE", 403),
    ],
)
def test_real_tls(monkeypatch, public, scheme, method, expected):  # M2 N7-R1
    from contextlib import nullcontext

    from cc_engine.api import app as base
    from cc_engine.api import p2_notion
    from cc_engine.config import Settings
    from cc_engine.domain.errors import ApiError
    from fastapi import FastAPI, Request

    monkeypatch.delenv("CC_ALLOW_FAKE_NOTION", raising=False)
    monkeypatch.setattr(p2_notion, "tx", lambda _: nullcontext(None))
    ad = public is None and method == "DELETE"
    monkeypatch.setattr(base, "_user", lambda *_: {"auth_source": "ad" if ad else "local"})
    monkeypatch.setattr(p2_notion.users, "has_role", lambda *_: True)
    app = FastAPI()
    p2_notion.register(app, Settings("", "", "", "", public_url=public), "")
    # Invalid fields stop immediately after the TLS check. ASGI supplies the trusted scheme.
    with pytest.raises(ApiError) as exc:
        route = next(r for r in app.routes if r.path.endswith("/credential") and method in r.methods)
        route.endpoint(
            Request(
                {"type": "http", "scheme": scheme, "server": ("test", 80), "path": route.path, "method": method, "headers": [(b"x-forwarded-proto", b"https")]}
            ),
            {},
        )
    assert exc.value.status == expected
    if ad:
        assert "本機帳號" in exc.value.message
    elif expected == 403:
        assert exc.value.code == "tls_required"


@pytest.mark.parametrize("status", [400, 401, 403, 404, 409, 422])
def test_terminal_errors(status):  # m4 N7-R9
    from cc_engine.domain.notion import Failure, retry

    assert retry(Failure(status), 1) is None


@pytest.mark.parametrize(
    "response", [{}, {"results": [{}]}, {"results": {}}, {"results": [{"object": "page", "id": "bad"}]}, {"results": [], "has_more": True, "next_cursor": None}]
)
def test_invalid_search(response):  # m9 N7-R5
    from cc_engine.domain.notion import Client, Failure, Pace, destinations

    replies = iter([response, {"results": []}])
    with pytest.raises(Failure) as exc:
        destinations(Client("example", lambda *a, **k: httpx.Response(200, json=next(replies)), Pace(lambda: 0, lambda _: None)))
    assert exc.value.status == 502


@pytest.mark.parametrize(
    "status,body", [(404, {}), (400, {"message": "Can't edit page that is archived."}), (200, {"archived": True}), (200, {"in_trash": True})]
)
def test_recreate_removed_page(status, body):  # M5 N7-R6
    from uuid import uuid4

    from cc_engine.domain.notion import Client, Pace, deliver

    old, new = str(uuid4()), str(uuid4())
    saved = []

    def send(method, url, **kwargs):
        if method == "PATCH":
            return httpx.Response(status, json=body)
        assert method == "POST" and saved == [None]
        return httpx.Response(200, json={"id": new})

    deliver(Client("example", send, Pace(lambda: 0, lambda _: None)), {"properties": {}, "parent": {}, "batches": [[1]]}, old, saved.append)
    assert saved == [None, new]


def test_database_schema():  # M4 N7-R5,R6
    from cc_engine.domain import notion as n
    from cc_engine.domain.errors import ApiError

    props = {"Subject": {"type": "title"}, "類型": {"type": "number"}}

    def send(method, url, **kwargs):
        assert method == "GET" and url.endswith("/databases/db")
        return httpx.Response(200, json={"properties": props})

    c = n.Client("example", send, n.Pace(lambda: 0, lambda _: None))
    with pytest.raises(ApiError) as exc:
        n.database_title(c, "db")
    assert exc.value.status == 409
    for name in ("類型", "專案", "版本", "狀態", "Command Center", "歸檔時間", "rich_text", "date", "url"):
        assert name in exc.value.message
    props.update({name: {"type": "rich_text"} for name in ("類型", "專案", "版本", "狀態")})
    props.update({"Command Center": {"type": "url"}, "歸檔時間": {"type": "date"}})
    assert n.database_title(c, "db") == "Subject"


def test_fake_binding(monkeypatch):  # FIX-E6 stack
    from cc_testkit import fake_notion

    for key in ("CC_FAKE_NOTION_HOST", "CC_FAKE_NOTION_PORT"):
        monkeypatch.delenv(key, raising=False)
    assert fake_notion.address() == ("127.0.0.1", 9900)
    monkeypatch.setenv("CC_FAKE_NOTION_HOST", "192.0.2.1")
    monkeypatch.setenv("CC_FAKE_NOTION_PORT", "9901")
    assert fake_notion.address() == ("192.0.2.1", 9901)


def test_bad_identity_is_not_a_success_or_retryable_server_failure():  # m9 m4
    from cc_engine.domain.notion import Client, Failure, Pace, retry

    client = Client("example", lambda *a, **k: httpx.Response(200, json={}), Pace())
    with pytest.raises(Failure) as exc:
        client.check_identity()
    assert exc.value.status == 502
    assert retry(exc.value, 1) is None
    assert retry(Failure(502), 1) == 1


def test_file_rejection_tracks_only_that_file(monkeypatch, tmp_path):  # m4 N7-R4
    from cc_engine.api import p2_notion
    from cc_engine.domain import notion as n

    monkeypatch.setenv("CC_SECRETS_DIR", str(tmp_path))
    monkeypatch.setattr(n, "current", lambda _: None)
    path = tmp_path / "notion/token"
    path.parent.mkdir()
    path.write_text(os.urandom(16).hex())
    path.chmod(0o640)
    n.invalidate(None, n.client(None))
    assert p2_notion.summary(None)["status"] == "invalid"
    path.write_text(os.urandom(16).hex())
    assert p2_notion.summary(None)["status"] == "configured"


def test_invalid_property_is_not_an_archived_page():  # M5 m4 N7-R6
    from cc_engine.domain.notion import Client, Failure, deliver

    def send(method, url, **kwargs):
        assert method == "PATCH"
        return httpx.Response(400, json={"message": "Archived Date is not a property"})

    saved = []
    with pytest.raises(Failure) as error:
        deliver(Client("example", send), {"properties": {}, "batches": [[1]]}, "old", saved.append)
    assert error.value.status == 400 and not saved


def test_bad_search_title():  # m9
    from uuid import uuid4

    from cc_engine.domain.notion import Client, Failure, destinations

    data = {"results": [{"object": "database", "id": str(uuid4()), "title": {}}]}
    with pytest.raises(Failure) as exc:
        destinations(Client("example", lambda *a, **k: httpx.Response(200, json=data)))
    assert exc.value.status == 502
