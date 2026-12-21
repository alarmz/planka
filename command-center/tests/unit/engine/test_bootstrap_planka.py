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
