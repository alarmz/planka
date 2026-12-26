"""AD login settings page (ADR-0023 §2.4): what is configured and a connection test. `user_admin` only; no response, audit
row or log line contains the query account's password or anything a user typed as a password.

The directory is asked outside of any database transaction (it may block for the connection timeout)."""
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI, Request

from cc_engine.config import Settings
from cc_engine.db.conn import tx
from cc_engine.domain import ad, repos, service, users
from cc_engine.domain.errors import ApiError, conflict


def settings_json(settings: ad.AdSettings | None, secrets_root: Path, expiry: Any = ad.certificate_expiry) -> dict[str, Any]:
    """The whole page: enabled, host, certificate expiry, state of the password file (present / missing / bad_mode)."""
    return {"enabled": settings is not None,
            "host": settings.host if settings else None,
            "certificate_expires_at": service.iso(expiry(settings)) if settings else None,
            "bind_password": ad.bind_password_state(settings.secrets_dir if settings else secrets_root)}


def probe_json(steps: list[dict[str, str]]) -> dict[str, Any]:
    return {"ok": all(s["result"] == "pass" for s in steps), "steps": steps}


def register(app: FastAPI, cfg: Settings, api: str) -> None:
    from cc_engine.api import app as base

    def user_admin(request: Request) -> dict[str, Any]:
        with tx(cfg.db_dsn) as conn:
            user: dict[str, Any] = base._user(conn, request)
            if not users.has_role(conn, user, "user_admin"):
                raise ApiError(403, "forbidden", "user_admin role required")
            return user

    @app.get(f"{api}/settings/auth")
    def get_auth_settings(request: Request) -> dict[str, Any]:
        user_admin(request)
        return settings_json(ad.settings_from_env(), repos.secrets_dir())

    @app.post(f"{api}/settings/auth/test")
    def test_auth_settings(request: Request, body: Any = Body(...)) -> dict[str, Any]:
        user = user_admin(request)
        data = base._shape(body, {"username": str})
        if not 1 <= len(data["username"]) <= 128:
            raise base._bad("username must be 1-128 characters", field="username")
        settings = ad.settings_from_env()
        if settings is None:
            raise conflict("ad_not_configured", "AD login is not configured")
        result = probe_json(ad.probe(settings, data["username"]))
        with tx(cfg.db_dsn) as conn:
            service.audit(conn, f"user:{user['username']}", "auth.ad_test", "settings:auth", "ok" if result["ok"] else "failed", request.state.cid)
        return result
