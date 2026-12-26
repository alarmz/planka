"""Routes of PM-4 (/views). Owned by the PM-4 work order (docs/dev/PM-CONTRACT.md §2)."""
from typing import Any

from fastapi import Body, FastAPI, Request, Response

from cc_engine.config import Settings
from cc_engine.db.conn import Conn, tx
from cc_engine.domain import service, views


def register(app: FastAPI, cfg: Settings, api: str) -> None:
    """Add this work order's routes. Shared helpers come from the app module, imported here (not at module top,
    which would be a circular import): `from cc_engine.api import app as base` -> base._user, base._grant, base._uuid ..."""
    from cc_engine.api import app as base

    def audit(conn: Conn, request: Request, user: dict[str, Any], action: str, view_id: str) -> None:
        service.audit(conn, f"user:{user['username']}", action, f"view:{view_id}", "ok", request.state.cid)

    @app.get(f"{api}/views")
    def list_views(request: Request) -> dict[str, Any]:
        with tx(cfg.db_dsn) as conn:
            return {"items": views.list_for(conn, base._user(conn, request))}

    @app.post(f"{api}/views", status_code=201)
    def create_view(request: Request, body: Any = Body(...)) -> dict[str, Any]:
        b = base._shape(body, {"name": str, "query": str}, {"project_id": (str, type(None))})
        project_id = base._valid_uuid(b["project_id"], "project_id") if b.get("project_id") is not None else None
        with tx(cfg.db_dsn) as conn:
            u = base._user(conn, request)
            v = views.create(conn, u, b["name"], b["query"], project_id)
            audit(conn, request, u, "view.create", v["id"])
            return v

    @app.patch(f"{api}/views/{{view_id}}")
    def update_view(view_id: str, request: Request, body: Any = Body(...)) -> dict[str, Any]:
        b = base._shape(body, {}, {"name": str, "query": str})
        with tx(cfg.db_dsn) as conn:
            u = base._user(conn, request)
            v = views.update(conn, u, base._uuid(view_id, "view"), b.get("name"), b.get("query"))
            audit(conn, request, u, "view.update", v["id"])
            return v

    @app.delete(f"{api}/views/{{view_id}}", status_code=204)
    def delete_view(view_id: str, request: Request) -> Response:
        with tx(cfg.db_dsn) as conn:
            u = base._user(conn, request)
            vid = base._uuid(view_id, "view")
            views.delete(conn, u, vid)
            audit(conn, request, u, "view.delete", vid)
        return Response(status_code=204)
