"""ADR-0023 §2.1 wiring (integrator): auth.login hands names without a local account to ad_login.login and opens the
session for the row it returns. The directory itself is covered by test_ad.py / test_ad_login.py."""
from __future__ import annotations

import secrets
from typing import Any

import pytest
from cc_engine import auth
from cc_engine.domain import ad, ad_login


class Db:
    """Answers the one lookup auth.login makes by username and records every statement."""

    def __init__(self, row: dict[str, Any] | None = None) -> None:
        self.row, self.sql = row, []

    def execute(self, sql: str, params: Any = None) -> Any:
        self.sql.append((" ".join(sql.split()), params))
        row = self.row if "from engine.users where username" in sql else None

        class R:
            def fetchone(self) -> Any:
                return row
        return R()

    def sessions(self) -> list[Any]:
        return [p for s, p in self.sql if s.startswith("insert into engine.sessions")]


SETTINGS: Any = object()   # auth.login only passes it through


def test_name_without_a_local_account_is_asked_of_ad_and_gets_a_session(monkeypatch):  # D7-R13 / D7-001
    seen = []
    monkeypatch.setattr(ad_login, "login", lambda conn, s, u, p: seen.append((s, u, p)) or {"id": "U1", "username": "alice"})
    db = Db(None)
    token = auth.login(db, "CORP\\alice", "pw-of-alice", 60, ad_settings=SETTINGS)
    assert token and seen == [(SETTINGS, "CORP\\alice", "pw-of-alice")]
    assert [p[1] for p in db.sessions()] == ["U1"]
    assert all("pw-of-alice" not in str(p) for _, p in db.sql)


def test_ad_refusal_is_a_plain_refusal(monkeypatch):  # D7-R13 / D7-002
    monkeypatch.setattr(ad_login, "login", lambda *a: None)
    db = Db(None)
    assert auth.login(db, "alice", "wrong", 60, ad_settings=SETTINGS) is None and db.sessions() == []


def test_local_account_never_reaches_ad(monkeypatch):  # D7-R13 / D7-005
    monkeypatch.setattr(ad_login, "login", lambda *a: pytest.fail("AD asked for a local account"))
    db = Db({"id": "L1", "password_hash": auth.hash_password("right-password"), "disabled": False, "auth_source": "local"})
    assert auth.login(db, "carol", "wrong-password", 60, ad_settings=SETTINGS) is None


def test_known_ad_account_is_checked_by_ad_not_by_a_local_hash(monkeypatch):  # D7-R13
    monkeypatch.setattr(ad_login, "login", lambda conn, s, u, p: {"id": "U2", "username": "bob"})
    db = Db({"id": "U2", "password_hash": None, "disabled": False, "auth_source": "ad"})
    assert auth.login(db, "bob", "pw", 60, ad_settings=SETTINGS)
    assert [p[1] for p in db.sessions()] == ["U2"]


def test_without_ad_settings_nothing_changes(monkeypatch):  # ADR-0023 §2.4: AD not configured = local accounts only
    monkeypatch.setattr(ad_login, "login", lambda *a: pytest.fail("AD asked while not configured"))
    assert auth.login(Db(None), "alice", secrets.token_hex(), 60) is None
    assert auth.login(Db({"id": "U2", "password_hash": None, "disabled": False, "auth_source": "ad"}), "bob", "pw", 60) is None


def test_ad_outage_is_not_a_wrong_password(monkeypatch):  # D7-R13 / D7-004
    def down(*a: Any) -> Any:
        raise ad.AdUnavailable("down")
    monkeypatch.setattr(ad_login, "login", down)
    with pytest.raises(ad.AdUnavailable):
        auth.login(Db(None), "alice", "pw", 60, ad_settings=SETTINGS)


def test_nul_in_the_name_is_refused_before_any_query(monkeypatch):  # D7-R13 / D7-002 (E4 report §6.1)
    monkeypatch.setattr(ad_login, "login", lambda *a: pytest.fail("asked"))
    db = Db(None)
    assert auth.login(db, "ali\x00ce", "pw", 60, ad_settings=SETTINGS) is None and db.sql == []


# ---------------------------------------------------------------- the session check and the login route (api/app.py)
from contextlib import contextmanager  # noqa: E402
from types import SimpleNamespace  # noqa: E402
from unittest.mock import Mock  # noqa: E402

from cc_engine.api import app as appmod  # noqa: E402
from cc_engine.config import Settings  # noqa: E402
from cc_engine.domain.errors import ApiError  # noqa: E402
from starlette.requests import Request  # noqa: E402


def _request(path: str = "/api/v1/projects") -> Request:
    return Request({"type": "http", "path": path, "headers": [], "app": SimpleNamespace(state=SimpleNamespace(db_dsn="dsn-of-the-engine"))})


def test_ad_session_is_rechecked_in_its_own_transaction_and_ends_with_401(monkeypatch):  # D7-R13 / D7-004 (E4 report §6.1)
    opened, committed = [], []

    @contextmanager
    def tx(dsn: str):
        opened.append(dsn)
        yield "own-conn"
        committed.append(dsn)       # reached only when the block did not raise: the revocation is committed

    monkeypatch.setattr(appmod, "tx", tx)
    monkeypatch.setattr(auth, "session_user", lambda *_: {"id": "U1", "auth_source": "ad", "must_change_password": False})
    monkeypatch.setattr(ad, "settings_from_env", lambda *a: SETTINGS)
    asked = []
    monkeypatch.setattr(ad_login, "recheck", lambda conn, s, u: asked.append((conn, s, u["id"])) or False)
    with pytest.raises(ApiError) as e:
        appmod._user(Mock(), _request())
    assert e.value.status == 401
    assert asked == [("own-conn", SETTINGS, "U1")] and opened == committed == ["dsn-of-the-engine"]


def test_ad_session_that_still_stands_goes_on(monkeypatch):  # D7-R13 / D7-004
    @contextmanager
    def tx(dsn: str):
        yield "own-conn"
    monkeypatch.setattr(appmod, "tx", tx)
    monkeypatch.setattr(auth, "session_user", lambda *_: {"id": "U1", "auth_source": "ad", "must_change_password": False})
    monkeypatch.setattr(ad, "settings_from_env", lambda *a: SETTINGS)
    monkeypatch.setattr(ad_login, "recheck", lambda *a: True)
    assert appmod._user(Mock(), _request())["id"] == "U1"


def test_local_session_never_asks_the_directory(monkeypatch):  # ADR-0023 §2.3
    monkeypatch.setattr(auth, "session_user", lambda *_: {"id": "L1", "auth_source": "local", "must_change_password": False})
    monkeypatch.setattr(ad, "settings_from_env", lambda *a: pytest.fail("AD settings read for a local session"))
    monkeypatch.setattr(ad_login, "recheck", lambda *a: pytest.fail("AD asked for a local session"))
    assert appmod._user(Mock(), _request())["id"] == "L1"


def test_login_route_reports_an_ad_outage_as_503_and_audits_it(monkeypatch):  # D7-R13 / D7-004
    @contextmanager
    def tx(dsn: str):
        yield Mock()
    monkeypatch.setattr(appmod, "tx", tx)
    monkeypatch.setattr(ad, "settings_from_env", lambda *a: SETTINGS)

    def down(*a: Any, **k: Any) -> Any:
        raise ad.AdUnavailable("down")
    monkeypatch.setattr(auth, "login", down)
    audits = []
    monkeypatch.setattr(appmod.service, "audit", lambda conn, actor, action, obj, result, cid: audits.append((action, obj, result)))
    api = appmod.create_app(Settings("", "", "", "", background=False))
    route = next(r for r in api.routes if getattr(r, "path", "") == "/api/v1/auth/login")
    request = _request("/api/v1/auth/login")
    request.state.cid = "cid"
    with pytest.raises(ApiError) as e:
        route.endpoint(request=request, response=Mock(), body={"username": "alice", "password": "pw"})
    assert (e.value.status, e.value.code) == (503, "ad_unavailable") and "AD" in e.value.message
    assert audits == [("auth.login", "session", "ad_unavailable")]
