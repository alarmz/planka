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


def test_stale_write():  # U7-R12
    db = Mock()
    row = {"id": uuid4(), "version": 4, "disabled": False}
    db.execute.return_value.fetchone.return_value = row
    with pytest.raises(ApiError) as error:
        users.lock_user(db, row["id"], 3)
    assert error.value.status == 409 and row["disabled"] is False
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
