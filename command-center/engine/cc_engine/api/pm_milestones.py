"""PM-7 milestone, project health and status note routes."""
from typing import Any

from fastapi import Body, FastAPI, Request, Response

from cc_engine.config import Settings
from cc_engine.db.conn import Conn, tx
from cc_engine.domain import access, milestones, service
from cc_engine.domain.milestones import Row


def register(app: FastAPI, cfg: Settings, api: str) -> None:
    from cc_engine.api import app as base

    collection = f"{api}/projects/{{projectId}}/milestones"
    resource = f"{api}/milestones/{{milestoneId}}"

    def authorize(conn: Conn, user: Row, mid: str) -> str:
        pid = str(milestones.lookup(conn, mid)["project_id"])
        access.require(conn, user, pid, "operator", "milestone")
        return pid

    @app.get(collection)
    def listing(projectId: str, request: Request) -> Row:
        with tx(cfg.db_dsn) as conn:
            user = base._user(conn, request)
            pid = base._uuid(projectId, "project")
            role = base._grant(conn, user, pid)
            return {**milestones.summaries(conn, [pid])[pid], "can_edit": role in ("operator", "owner"), "can_edit_note": role == "owner"}

    @app.post(collection, status_code=201)
    def create(projectId: str, request: Request, body: Any = Body(...)) -> Row:
        with tx(cfg.db_dsn) as conn:
            user = base._user(conn, request)
            pid = base._uuid(projectId, "project")
            base._grant(conn, user, pid, "operator")
            data = base._shape(body, {"name": str}, {"target_date": (str, type(None))})
            result = milestones.save(conn, pid, data)
            service.audit(conn, f"user:{user['username']}", "milestone.create", f"milestone:{result['id']}", "ok", request.state.cid)
            return result

    @app.patch(resource)
    def update(milestoneId: str, request: Request, body: Any = Body(...)) -> Row:
        with tx(cfg.db_dsn) as conn:
            user = base._user(conn, request)
            mid = base._uuid(milestoneId, "milestone")
            pid = authorize(conn, user, mid)
            data = base._shape(body, {}, {"name": str, "target_date": (str, type(None))})
            if not data:
                raise base._bad("no changes supplied")
            result = milestones.save(conn, pid, data, mid)
            service.audit(conn, f"user:{user['username']}", "milestone.update", f"milestone:{mid}", "ok", request.state.cid)
            return result

    @app.delete(resource, status_code=204)
    def delete(milestoneId: str, request: Request) -> Response:
        with tx(cfg.db_dsn) as conn:
            user = base._user(conn, request)
            mid = base._uuid(milestoneId, "milestone")
            authorize(conn, user, mid)
            milestones.delete(conn, mid)
            service.audit(conn, f"user:{user['username']}", "milestone.delete", f"milestone:{mid}", "ok", request.state.cid)
            return Response(status_code=204)

    @app.put(f"{api}/tasks/{{taskId}}/milestone")
    def assign(taskId: str, request: Request, body: Any = Body(...)) -> Row:
        with tx(cfg.db_dsn) as conn:
            user = base._user(conn, request)
            task = base._task_for(conn, user, taskId, "operator")
            mid = base._shape(body, {"milestone_id": (str, type(None))})["milestone_id"]
            if mid is not None:
                mid = base._valid_uuid(mid, "milestone_id")
            changed = milestones.assign(conn, task, mid)
            service.audit(conn, f"user:{user['username']}", "task.milestone", f"task:{task['id']}", "ok", request.state.cid)
            return base._task_extras(conn, [service.task_json(changed)])[0]

    @app.put(f"{api}/projects/{{projectId}}/status-note")
    def note(projectId: str, request: Request, body: Any = Body(...)) -> Row:
        with tx(cfg.db_dsn) as conn:
            user = base._user(conn, request)
            pid = base._uuid(projectId, "project")
            base._grant(conn, user, pid, "owner")
            data = base._shape(body, {"note": str})
            result = milestones.set_note(conn, pid, user, data["note"])
            service.audit(conn, f"user:{user['username']}", "project.status_note", f"project:{pid}", "ok", request.state.cid)
            return result
