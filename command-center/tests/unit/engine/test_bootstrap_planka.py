"""bootstrap-planka issues a new service API key when the one in the env file is not accepted by this Planka
(a stack rebuilt from empty volumes keeps its env file: the old key would leave the Engine with HTTP 401 on every call)."""
from __future__ import annotations

import argparse
from types import SimpleNamespace

import pytest
from cc_engine import admin
from cc_engine.adapters.planka.client import PlankaError


@pytest.mark.parametrize(("stored_key_works", "issued"), [(True, 0), (False, 1)])
def test_stale_service_key_is_replaced(monkeypatch, stored_key_works, issued):
    calls, written = [], {}

    def req(method, path, data=None):
        calls.append((method, path))
        if (method, path) == ("GET", "/api/users"):
            return {"items": [{"id": "7", "username": admin.SERVICE_USERNAME}]}
        if (method, path) == ("POST", "/api/users/7/api-key"):
            return {"included": {"apiKey": "new-key"}}
        if (method, path) == ("GET", "/api/webhooks"):
            return {"items": [{"name": "cc-engine"}]}
        raise AssertionError((method, path))

    def me_with_stored_key():
        if not stored_key_works:
            raise PlankaError(401, "/api/users/me")
        return {"id": "7"}

    monkeypatch.setenv("CC_PLANKA_SERVICE_API_KEY", "key-from-the-previous-stack")
    monkeypatch.setattr(admin, "planka_admin", lambda: SimpleNamespace(req=req))
    monkeypatch.setattr(admin, "planka_url", lambda: "http://planka.invalid")
    monkeypatch.setattr(admin, "Planka", lambda url, api_key=None, **_: SimpleNamespace(me=me_with_stored_key))
    monkeypatch.setattr(admin, "set_env_key", lambda key, value: written.__setitem__(key, value))

    assert admin.cmd_bootstrap_planka(argparse.Namespace(rotate=False, webhook_url="http://engine/hook")) == 0

    assert calls.count(("POST", "/api/users/7/api-key")) == issued
    assert written.get("CC_PLANKA_SERVICE_API_KEY") == ("new-key" if issued else None)
    assert written["CC_PLANKA_SERVICE_USER_ID"] == "7"


def _bootstrap(monkeypatch, users):
    """Run bootstrap-planka against a Planka that has `users`; returns the calls it made with their bodies."""
    calls = []

    def req(method, path, data=None):
        calls.append((method, path, data))
        if (method, path) == ("GET", "/api/users"):
            return {"items": users}
        if (method, path) == ("POST", "/api/users"):
            return {"item": {"id": "9", **data}}
        if method == "PATCH" and path.startswith("/api/users/"):
            return {"item": {"id": path.rsplit("/", 1)[-1], **data}}
        if method == "POST" and path.endswith("/api-key"):
            return {"included": {"apiKey": "new-key"}}
        if (method, path) == ("GET", "/api/webhooks"):
            return {"items": [{"name": "cc-engine"}]}
        raise AssertionError((method, path))

    monkeypatch.delenv("CC_PLANKA_SERVICE_API_KEY", raising=False)
    monkeypatch.setattr(admin, "planka_admin", lambda: SimpleNamespace(req=req))
    monkeypatch.setattr(admin, "set_env_key", lambda key, value: None)
    assert admin.cmd_bootstrap_planka(argparse.Namespace(rotate=False, webhook_url="http://engine/hook")) == 0
    return calls


def test_a_new_service_user_may_create_projects(monkeypatch):  # ADR-0022 §2.2 A-3, ADR-0024 §2.1 step 3 (review P2-RE3 Q1)
    calls = _bootstrap(monkeypatch, [])
    created = next(data for method, path, data in calls if (method, path) == ("POST", "/api/users"))
    assert created["role"] == "projectOwner", "boardUser cannot create the project the owner approved"
    assert not [c for c in calls if c[0] == "PATCH"]


def test_an_existing_board_only_service_user_is_raised_once(monkeypatch):  # stacks bootstrapped before phase 2
    calls = _bootstrap(monkeypatch, [{"id": "7", "username": admin.SERVICE_USERNAME, "role": "boardUser"}])
    assert [(m, p, d) for m, p, d in calls if m == "PATCH"] == [("PATCH", "/api/users/7", {"role": "projectOwner"})]
    calls = _bootstrap(monkeypatch, [{"id": "7", "username": admin.SERVICE_USERNAME, "role": "projectOwner"}])
    assert not [c for c in calls if c[0] == "PATCH"]


def test_the_service_user_is_never_made_an_administrator(monkeypatch):  # least privilege: own projects only
    for users in ([], [{"id": "7", "username": admin.SERVICE_USERNAME, "role": "boardUser"}]):
        assert all((d or {}).get("role") != "admin" for _, _, d in _bootstrap(monkeypatch, users))
    # an operator who deliberately made it an administrator is not silently changed either way
    assert not [c for c in _bootstrap(monkeypatch, [{"id": "7", "username": admin.SERVICE_USERNAME, "role": "admin"}]) if c[0] == "PATCH"]


@pytest.mark.parametrize(("key_owner", "issued"), [("7", 0), ("42", 1)])
def test_a_working_key_of_another_planka_user_is_not_kept(monkeypatch, key_owner, issued):  # review P2-VB #4
    """The env file may hold a key that Planka accepts but that belongs to someone else (an administrator's, say): the
    Engine would then create boards as that user while recording the service user's id."""
    calls, written = [], {}

    def req(method, path, data=None):
        calls.append((method, path))
        if (method, path) == ("GET", "/api/users"):
            return {"items": [{"id": "7", "username": admin.SERVICE_USERNAME, "role": "projectOwner"}]}
        if (method, path) == ("POST", "/api/users/7/api-key"):
            return {"included": {"apiKey": "new-key"}}
        if (method, path) == ("GET", "/api/webhooks"):
            return {"items": [{"name": "cc-engine"}]}
        raise AssertionError((method, path))

    monkeypatch.setenv("CC_PLANKA_SERVICE_API_KEY", "a-key-planka-accepts")
    monkeypatch.setattr(admin, "planka_admin", lambda: SimpleNamespace(req=req))
    monkeypatch.setattr(admin, "planka_url", lambda: "http://planka.invalid")
    monkeypatch.setattr(admin, "Planka", lambda url, api_key=None, **_: SimpleNamespace(me=lambda: {"id": key_owner}))
    monkeypatch.setattr(admin, "set_env_key", lambda key, value: written.__setitem__(key, value))
    assert admin.cmd_bootstrap_planka(argparse.Namespace(rotate=False, webhook_url="http://engine/hook")) == 0
    assert calls.count(("POST", "/api/users/7/api-key")) == issued
    assert written.get("CC_PLANKA_SERVICE_API_KEY") == ("new-key" if issued else None)
