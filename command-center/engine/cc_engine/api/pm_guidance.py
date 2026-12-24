"""PM-9 project guidance routes."""
from typing import Any

from fastapi import Body, FastAPI, Request

from cc_engine.config import Settings
from cc_engine.db.conn import tx
from cc_engine.domain import guidance, service
from cc_engine.domain.errors import not_found


def register(app: FastAPI, cfg: Settings, api: str) -> None:
    from cc_engine.api import app as base

    path = f"{api}/projects/{{project_id}}/guidance"

    @app.get(path)
    def get_guidance(project_id: str, request: Request) -> dict[str, Any]:
        with tx(cfg.db_dsn) as conn:
            user = base._user(conn, request)
            pid = base._uuid(project_id, "project")
            role = base._grant(conn, user, pid)
            return guidance.overview(conn, pid, role == "owner")

    @app.get(path + "/{revision}")
    def get_guidance_revision(project_id: str, revision: int, request: Request) -> dict[str, Any]:
        with tx(cfg.db_dsn) as conn:
            user = base._user(conn, request)
            pid = base._uuid(project_id, "project")
            base._grant(conn, user, pid)
            row = guidance.at(conn, pid, revision)
            if row is None:
                raise not_found("guidance")
            return row

    @app.put(path)
    def put_guidance(project_id: str, request: Request, body: Any = Body(...)) -> dict[str, Any]:
        with tx(cfg.db_dsn) as conn:
            user = base._user(conn, request)
            pid = base._uuid(project_id, "project")
            base._grant(conn, user, pid, "owner")
            data = base._shape(body, {"content": str, "base_revision": int})
            revision = guidance.save(conn, pid, user["id"], data["content"], data["base_revision"])
            service.audit(conn, f"user:{user['username']}", "project.guidance_update", f"project:{pid}", "ok", request.state.cid)
            return {"revision": revision, "content": data["content"]}
