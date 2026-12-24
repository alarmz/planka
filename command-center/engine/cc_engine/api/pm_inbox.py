"""Routes of PM-5 (/me/inbox). Owned by the PM-5 work order (docs/dev/PM-CONTRACT.md §2)."""
from typing import Any

from fastapi import Body, FastAPI, Request

from cc_engine.config import Settings
from cc_engine.db.conn import tx
from cc_engine.domain import my_inbox


def register(app: FastAPI, cfg: Settings, api: str) -> None:
    from cc_engine.api import app as base

    @app.get(f"{api}/me/inbox")
    def inbox(request: Request, type: str | None = None) -> dict[str, Any]:
        with tx(cfg.db_dsn) as conn:
            user = base._user(conn, request)
            if type is not None and type not in my_inbox.FILTERS:
                raise base._bad("invalid inbox type")
            return my_inbox.inbox(conn, user, type, request.state.cid)

    @app.post(f"{api}/me/inbox/read")
    def mark(request: Request, body: Any = Body(...)) -> dict[str, Any]:
        with tx(cfg.db_dsn) as conn:
            user = base._user(conn, request)
            data = base._shape(body, {"read": bool}, {"keys": list, "all": bool})
            keys = data.get("keys")
            if "all" in data:
                if not data["all"] or not data["read"] or keys is not None:
                    raise base._bad("all requires read=true and no keys")
            elif keys is None or not all(isinstance(k, str) for k in keys):
                raise base._bad("keys must be an array of strings")
            return my_inbox.mark(conn, user, keys, data["read"], request.state.cid)
