"""Planning routes (ADR-0022)."""
from typing import Any, Literal

from fastapi import Body, FastAPI, Header, Request

from cc_engine.config import Settings
from cc_engine.db.conn import Conn, tx
from cc_engine.domain import planning, runner_gateway, service
from cc_engine.domain.errors import ApiError, not_found

Row = dict[str, Any]


def register(app: FastAPI, cfg: Settings, api: str) -> None:
    from cc_engine.api import app as base

    def session(conn: Conn, request: Request) -> Row:
        if base._bearer(request.headers.get("authorization")):
            raise ApiError(403, "forbidden", "user session required")
        return base._user(conn, request)

    @app.get(f"{api}/proposals")
    def proposals(request: Request) -> Row:
        with tx(cfg.db_dsn) as conn:
            return {"items": planning.visible(conn, session(conn, request))}

    @app.get(f"{api}/proposals/{{proposal_id}}")
    def proposal(proposal_id: str, request: Request) -> Row:
        with tx(cfg.db_dsn) as conn:
            items = planning.visible(conn, session(conn, request), base._uuid(proposal_id, "proposal"))
            if not items:
                raise not_found("proposal")
            return items[0]

    def enqueue(request: Request, body: Any, project_id: str | None = None) -> Row:
        with tx(cfg.db_dsn) as conn:
            u = session(conn, request)
            key = base._key(request.headers.get("idempotency-key"))
            scope = f"planning:{u['id']}:{project_id or 'new'}"
            if project_id:
                base._grant(conn, u, project_id, "operator")
                b = base._shape(body, {"note": str}, {"spec_id": str})
            else:
                b = base._shape(body, {"idea": str}, {"owner_id": str, "owner_username": str, "repo_target_id": str,
                                                      "attachment_ids": list, "send_attachments": bool})
                if "owner_id" in b and "owner_username" in b:
                    raise base._bad("give owner_id or owner_username, not both", field="owner_username")
            for field in ("owner_id", "repo_target_id", "spec_id"):
                if field in b:
                    b[field] = base._valid_uuid(b[field], field)
            if "attachment_ids" in b:
                b["attachment_ids"] = [base._valid_uuid(v, "attachment_ids") for v in b["attachment_ids"]]
            conn.execute("select pg_advisory_xact_lock(hashtextextended(%s,0))", [scope + key])
            digest, prev = service.idempotent(conn, scope, key, b)
            if prev:
                return prev[1]
            if project_id:
                pid = planning.draft(conn, project_id, u, b["note"], request.state.cid, b.get("spec_id"))
            else:
                pid = planning.submit(conn, u, b, request.state.cid)
            result = planning.view(planning.get(conn, pid))
            service.remember(conn, scope, key, digest, 201, result)
            return result

    @app.post(f"{api}/proposals", status_code=201)
    def submit(request: Request, body: Any = Body(...)) -> Row:
        return enqueue(request, body)

    @app.post(f"{api}/projects/{{project_id}}/spec-drafts", status_code=201)
    def request_draft(project_id: str, request: Request, body: Any = Body(...)) -> Row:
        return enqueue(request, body, base._uuid(project_id, "project"))

    @app.post(f"{api}/proposals/{{proposal_id}}/{{action}}")
    def decide(proposal_id: str, action: Literal["create", "return", "accept", "answer", "reject"], request: Request, body: Any = Body(...)) -> Row:
        with tx(cfg.db_dsn) as conn:
            u = session(conn, request)
            required: dict[str, type | tuple[type, ...]] = {"expected_version": int}
            if action == "return":
                required["feedback"] = str
            b = base._shape(body, required, {"selected": list, "text": str} if action == "answer" else {})
            return planning.decide(conn, cfg, u, base._uuid(proposal_id, "proposal"), action, b, request.state.cid)

    @app.post(f"{api}/attempts/{{attempt_id}}/proposals", status_code=202)
    def suggest(attempt_id: str, request: Request, body: Any = Body(...), authorization: str | None = Header(None)) -> Row:
        with tx(cfg.db_dsn) as conn:
            agent = base._agent(conn, authorization, wind_down=False)
            b = base._shape(body, {"event": dict, "fencing_token": str})
            e = base._shape(b["event"], {"attempt_id": str, "epoch": int, "seq": int, "kind": str, "at": str, "data": dict})
            if e["kind"] != "proposal":
                raise base._bad("expected proposal event")
            return runner_gateway.events(conn, agent, base._uuid(attempt_id, "attempt"), [e], request.state.cid, b["fencing_token"])
