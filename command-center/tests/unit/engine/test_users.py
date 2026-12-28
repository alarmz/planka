import json
import secrets
from contextlib import nullcontext
from unittest.mock import Mock
from uuid import uuid4

import pytest
from cc_engine import auth
from cc_engine.api import app, p2_users
from cc_engine.config import Settings
from cc_engine.domain import users
from cc_engine.domain.errors import ApiError
from fastapi import Request
from starlette.routing import Match


def test_stale_write(admin_api):  # U7-R12
    db, call = admin_api
    with pytest.raises(ApiError) as error:
        call("PATCH", f"users/{uuid4()}", body={"expected_version": 0, "disabled": True})
    assert (error.value.status, error.value.code) == (409, "version_conflict")
    assert any("for update" in c.args[0] for c in db.execute.call_args_list)
    assert all(c.args[0].strip().lower().startswith("select") for c in db.execute.call_args_list)


def test_ad_never_checks_local_hash(monkeypatch):  # U7-R9
    db = Mock()
    db.execute.return_value.fetchone.return_value = {"auth_source": "ad", "password_hash": None}
    check = Mock(side_effect=AssertionError)
    monkeypatch.setattr(auth, "verify_password", check)
    assert auth.login(db, "ad", secrets.token_hex(), 60) is None
    check.assert_not_called()


def test_reset_audit(caplog):  # U7-R3 U7-R11
    db = Mock()
    target = {"id": uuid4(), "version": 3, "auth_source": "local", "must_change_password": False}
    result = users.reset_password(db, target, "user:boss", "cid")
    password = result["temporary_password"]
    assert len(password) >= 12
    (audit,) = [c.args[1] for c in db.execute.call_args_list if "insert into engine.audit" in c.args[0]]
    assert audit[:3] == ["user:boss", "user.reset_password", f"user:{target['id']}"]
    assert audit[-1] == "cid"
    assert json.loads(audit[3]) == {"before": False, "after": True}
    assert password not in str(audit) + caplog.text
    assert "scrypt" not in str(audit) + caplog.text


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "users"),
        ("POST", "users"),
        ("PATCH", "users/{id}"),
        ("POST", "users/{id}/reset-password"),
        ("PUT", "users/{id}/roles/user_admin"),
        ("DELETE", "users/{id}/roles/user_admin"),
        ("GET", "default-grants"),
        ("POST", "default-grants"),
        ("DELETE", "default-grants"),
        ("POST", "default-grants/apply"),
        ("GET", "projects/{id}/members"),
        ("GET", "projects/{id}/members/{id}"),
        ("PUT", "projects/{id}/members/{id}"),
        ("DELETE", "projects/{id}/members/{id}"),
    ],
)
def test_admin_check_before_payload(monkeypatch, method, path):  # U7-R4 HTTP boundary
    db = Mock()
    db.execute.return_value.fetchone.return_value = None
    for module in (app, p2_users):
        monkeypatch.setattr(module, "tx", lambda _: nullcontext(db), raising=False)
    monkeypatch.setattr(auth, "session_user", lambda *_: {"id": uuid4(), "username": "reader", "must_change_password": False})
    api = app.create_app(Settings("", "", "", "", background=False))
    url = "/api/v1/" + path.format(id=uuid4())
    scope = {"type": "http", "method": method, "path": url, "headers": []}
    route, child = next((r, m) for r in api.routes for match, m in [r.matches(scope)] if match == Match.FULL)
    for headers, status in [([], 404 if path.startswith("projects") else 403), ([(b"authorization", b"Bearer " + secrets.token_hex().encode())], 401)]:
        request = Request({**scope, **child, "headers": headers})
        with pytest.raises(ApiError) as exc:
            route.endpoint(request=request, **child["path_params"])
        assert exc.value.status == status


def test_last_admin_cannot_be_revoked_even_by_cli():  # U7-R6
    db = Mock()
    db.execute.return_value.fetchone.side_effect = [{"role": "user_admin"}, None]
    with pytest.raises(ApiError) as error:
        users.change_role(db, uuid4(), "user_admin", False, "admin", None)
    assert error.value.status == 409 and error.value.code == "last_user_admin"
    assert all("delete" not in c.args[0].lower() for c in db.execute.call_args_list)


@pytest.mark.parametrize("path", ["projects", "users", "events", "default-grants"])
def test_password_gate(monkeypatch, path):  # U7-R3
    monkeypatch.setattr(auth, "session_user", lambda *_: {"must_change_password": True})
    request = Request({"type": "http", "path": "/api/v1/" + path, "headers": []})
    with pytest.raises(ApiError) as error:
        app._user(Mock(), request)
    assert (error.value.status, error.value.code) == (403, "password_change_required")


def test_change_password_rejects_agent(monkeypatch):  # U7-R4
    monkeypatch.setattr(app, "tx", lambda _: nullcontext(Mock()))
    api = app.create_app(Settings("", "", "", "", background=False))
    path = "/api/v1/auth/change-password"
    route = next(r for r in api.routes if r.path == path)
    request = Request({"type": "http", "path": path, "headers": [(b"authorization", b"Bearer " + secrets.token_hex().encode())]})
    with pytest.raises(ApiError) as error:
        route.endpoint(request=request, body={})
    assert error.value.status == 401


def test_owner_losing_authority_while_waiting(monkeypatch):  # U7-R5
    db = Mock()
    uid, pid = uuid4(), uuid4()
    monkeypatch.setattr(p2_users, "tx", lambda _: nullcontext(db))
    monkeypatch.setattr(auth, "session_user", lambda *_: {"id": uuid4(), "username": "former-owner"})
    monkeypatch.setattr(users, "has_role", lambda *_: False)
    grants = iter(["owner", None])
    monkeypatch.setattr(users.access, "role_in", lambda *_: next(grants, None))
    db.execute.return_value.fetchone.return_value = {"id": uid, "version": 1}
    api = app.create_app(Settings("", "", "", "", background=False))
    route = next(r for r in api.routes if r.path.endswith("/members/{user_id}") and "PUT" in r.methods)
    request = Request({"type": "http", "method": "PUT", "path": route.path, "headers": []})
    request.state.cid = str(uuid4())
    with pytest.raises(ApiError) as error:
        route.endpoint(request, str(pid), str(uid), {"expected_version": 1, "role": "owner"})
    assert error.value.status in (403, 404)
    assert not any("insert into engine.project_grants" in c.args[0] for c in db.execute.call_args_list)


@pytest.fixture
def admin_api(monkeypatch):
    db = Mock()
    actor = {"id": uuid4(), "username": "boss"}
    monkeypatch.setattr(auth, "session_user", lambda *_: actor)
    monkeypatch.setattr(users, "has_role", lambda *_: True)
    for module in (app, p2_users):
        monkeypatch.setattr(module, "tx", lambda _: nullcontext(db))
    api = app.create_app(Settings("", "", "", "", background=False))

    def call(method, path, **kwargs):
        scope = {"type": "http", "method": method, "path": "/api/v1/" + path, "scheme": "http",
                 "headers": [(b"idempotency-key", uuid4().hex.encode())], "query_string": b""}
        route, child = next((r, m) for r in api.routes for match, m in [r.matches(scope)] if match == Match.FULL)
        request = Request({**scope, **child})
        request.state.cid = str(uuid4())
        return route.endpoint(request=request, **child["path_params"], **kwargs)

    def execute(sql, params=None):
        cursor = Mock()
        cursor.fetchone.return_value = None
        if "returning id" in sql or "for update" in sql:
            cursor.fetchone.return_value = {"id": uuid4(), "version": 1, "disabled": False, "auth_source": "local", "must_change_password": False}
        return cursor

    db.execute.side_effect = execute
    return db, call


@pytest.mark.parametrize("field", ["digest", "audit"])
def test_create_metadata(admin_api, field):  # U7-R11 M1 m5
    db, call = admin_api
    data = {"username": "Alice", "display_name": "A", "email": "a@example.test"}
    call("POST", "users", body={**data, "password": secrets.token_hex()})
    if field == "digest":
        (digest,) = [c.args[1][2] for c in db.execute.call_args_list if "insert into engine.idempotency" in c.args[0]]
        assert digest == users.service.sha256_hex(data)
    else:
        (audit,) = [c.args[1][3] for c in db.execute.call_args_list if "insert into engine.audit" in c.args[0]]
        assert json.loads(audit)["after"] == {"username": "Alice", "display_name": "A"}


@pytest.mark.parametrize("name", [" Alice", "Alice "])
def test_username_whitespace(admin_api, name):  # U7-R1 Q5
    _, call = admin_api
    with pytest.raises(ApiError) as error:
        call("POST", "users", body={"username": name, "password": secrets.token_hex()})
    assert error.value.status == 400


@pytest.mark.parametrize("method,path,body", [
    ("POST", "users", {"username": "alice"}),
    ("PATCH", "users/{uid}", {"expected_version": 1, "disabled": False}),
    ("POST", "users/{uid}/reset-password", {"expected_version": 1}),
    ("PUT", "users/{uid}/roles/project_creator", {"expected_version": 1}),
    ("DELETE", "users/{uid}/roles/project_creator", {"expected_version": 1}),
    ("POST", "default-grants", {"role": "viewer"}),
    ("DELETE", "default-grants", {}),
    ("POST", "default-grants/apply", {"confirm": True}),
])
def test_admin_revoked_during_lock(admin_api, monkeypatch, method, path, body):  # U7-R4 m2
    db, call = admin_api
    lock = "pg_advisory" if path in ("users", "default-grants/apply") else "for update"
    monkeypatch.setattr(users, "has_role", lambda *_: not any(lock in c.args[0] for c in db.execute.call_args_list))
    if path == "users":
        body = {**body, "password": secrets.token_hex()}
    if path == "default-grants":
        body = {**body, "user_id": str(uuid4())}
    with pytest.raises(ApiError) as error:
        call(method, path.format(uid=uuid4()), body=body)
    assert error.value.status == 403
    assert all(c.args[0].strip().startswith("select") for c in db.execute.call_args_list)


@pytest.mark.parametrize("changed", ["disabled", "password_hash", "auth_source"])
def test_login_rechecks_after_verification(monkeypatch, changed):  # U7-R2 R3 m7
    db = Mock()
    row = {"id": uuid4(), "password_hash": secrets.token_hex(), "disabled": False, "auth_source": "local"}
    updated = dict(row, **{changed: {"disabled": True, "password_hash": secrets.token_hex(), "auth_source": "ad"}[changed]})
    db.execute.return_value.fetchone.side_effect = [row, updated]

    def verify(*_):
        assert "for update" not in db.execute.call_args.args[0].lower()
        return True

    monkeypatch.setattr(auth, "verify_password", verify)
    assert auth.login(db, "alice", secrets.token_hex(), 60) is None
    assert all(c.args[0].startswith("select") for c in db.execute.call_args_list)


def test_ad_change_password(admin_api):  # U7-R3 R9
    db, call = admin_api
    db.execute.side_effect = None
    db.execute.return_value.fetchone.return_value = {"version": 1, "auth_source": "ad"}
    with pytest.raises(ApiError) as error:
        call("POST", "auth/change-password", body={"expected_version": 1, "current_password": secrets.token_hex(), "new_password": secrets.token_hex()})
    assert (error.value.status, error.value.code) == (409, "external_account")


@pytest.fixture
def accounts():
    import sqlite3

    sql = sqlite3.connect(":memory:")
    sql.row_factory = lambda cur, row: dict(zip([d[0] for d in cur.description], row, strict=True))
    sql.executescript("""
        attach ':memory:' as engine;
        create table engine.users(id,username,display_name,version,disabled,must_change_password,planka_user_id);
        create table engine.projects(id);
        create table engine.project_grants(user_id,project_id,role);
        insert into engine.users values ('a','Alice','A',3,0,1,'42'),('b','Bob','B',1,1,0,'43');
    """)
    db = Mock()
    db.execute.side_effect = lambda query, args: sql.execute(query.replace("%s", "?").replace("::uuid", "").replace("::text", ""), args)
    try:
        yield db
    finally:
        sql.close()


def test_exact_member_lookup(admin_api, accounts):  # U7-R5 M2
    db, call = admin_api
    db.execute.side_effect = accounts.execute
    pid = str(uuid4())
    db.execute("insert into engine.projects values (%s)", [pid])
    db.execute("insert into engine.project_grants values ('b',%s,'viewer')", [pid])
    path = f"projects/{pid}/members"
    for name in ("", "Ali", "alice", "%"):
        assert call("GET", path, username=name) == {"items": []}
    assert call("GET", path, username="Alice") == {"items": [
        {"user_id": "a", "username": "Alice", "display_name": "A", "version": 3, "role": None}
    ]}
    assert call("GET", path, username="Bob") == call("GET", path)
    assert call("GET", path)["items"][0]["role"] == "viewer"


def test_disabled_owner_does_not_count(accounts):  # U7-R5 m3
    execute = accounts.execute.side_effect

    def read_only(query, args):
        assert query.strip().startswith("select"), "last active owner must be protected before any write"
        return execute(query, args)

    accounts.execute("insert into engine.project_grants values ('a','p','owner'),('b','p','owner')", [])
    accounts.execute.side_effect = read_only
    with pytest.raises(ApiError) as error:
        users.change_member(accounts, "a", "p", None, "user:Alice", None)
    assert error.value.code == "last_owner"
    assert users.access.role_in(accounts, {"id": "a"}, "p") == "owner"


@pytest.mark.parametrize("event", ["cardUpdate", "commentCreate"])
def test_planka_password_gate(accounts, monkeypatch, event):  # U7-R3 m4
    from cc_engine.adapters.planka import sync

    db, pk = Mock(), Mock()
    monkeypatch.setattr(sync, "tx", lambda _: nullcontext(db))
    task = {"id": uuid4(), "project_id": "p", "list_mapping": {"ready": "r"}, "state": "HOLD", "version": 1}

    def execute(query, args):
        if "engine.users" in query:
            return accounts.execute(query, args)
        cursor = Mock()
        cursor.fetchone.return_value = task if "engine.tasks" in query else None
        return cursor

    db.execute.side_effect = execute
    pk.me.return_value = {"id": "1"}
    pk.card.return_value = {"listId": "r", "description": f"{sync.MARKER}{task['id']}"}
    item = {"id": "2", "cardId": "3", "userId": "42", "text": "/cc ready"}
    pk.comments.return_value = [item]
    adapter = sync.PlankaSync("", pk)
    monkeypatch.setattr(adapter, "project_task", Mock())
    check = Mock(return_value="operator")
    monkeypatch.setattr(sync.access, "role_in", check)
    command = Mock(return_value="reply")
    monkeypatch.setattr(sync.commands, "execute", command)
    result = adapter.handle_delivery("test", {"event": event, "user": {"id": "42"}, "data": {"item": item}})
    if event == "cardUpdate":
        assert result == "ready_rejected:forbidden"
        check.assert_not_called()
    else:
        assert result == "comment_replied"
        assert command.call_args.args[1] is None
