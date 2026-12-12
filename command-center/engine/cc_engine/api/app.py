"""Engine API v1 (contracts/openapi/engine-v1.yaml) + same-origin Command Center web (ADR-0010 §1).

Request handling rules (SPEC §4): every mutating call validates identity, project grant, version and Idempotency-Key and
goes through cc_engine.domain.service; errors use error.schema.json and never contain secrets; resources of projects the
caller cannot see are 404.
"""
from __future__ import annotations

import hmac
import json
import logging
import os
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI, Header, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from psycopg.types.json import Jsonb
from starlette.exceptions import HTTPException as StarletteHTTPException

from cc_engine import auth, workers
from cc_engine.adapters.planka.client import Planka
from cc_engine.adapters.planka.sync import PlankaSync
from cc_engine.config import Settings, from_env
from cc_engine.db.conn import Conn, must, tx
from cc_engine.domain import fleet, runner_gateway, service
from cc_engine.domain.canonical import sha256_hex
from cc_engine.domain.errors import ApiError, not_found

log = logging.getLogger("cc_engine.api")
WEB_DIR = Path(os.environ.get("CC_WEB_DIR", Path(__file__).resolve().parents[3] / "web" / "dist"))
COOKIE = "cc_session"
JSON_T = dict[str, Any]


# ---------------------------------------------------------------- validation helpers
def _uuid(v: str, what: str) -> str:
    try:
        return str(uuid.UUID(v))
    except (ValueError, AttributeError, TypeError):
        raise not_found(what) from None


def _bad(msg: str, **details: Any) -> ApiError:
    return ApiError(400, "validation_failed", msg, details)


def _shape(body: Any, required: dict[str, type | tuple[type, ...]], optional: dict[str, type | tuple[type, ...]] | None = None) -> JSON_T:
    if not isinstance(body, dict):
        raise _bad("body must be a JSON object")
    allowed = {**required, **(optional or {})}
    extra = set(body) - set(allowed)
    if extra:
        raise _bad("unknown fields", fields=sorted(extra))
    for k, typ in allowed.items():
        if k not in body:
            if k in required:
                raise _bad(f"missing field {k}", field=k)
            continue
        v = body[k]
        if isinstance(v, bool) and bool not in (typ if isinstance(typ, tuple) else (typ,)):
            raise _bad(f"field {k} has the wrong type", field=k)
        if not isinstance(v, typ):
            raise _bad(f"field {k} has the wrong type", field=k)
    return body


def _valid_uuid(v: str, field: str) -> str:
    try:
        return str(uuid.UUID(v))
    except (ValueError, AttributeError, TypeError):
        raise _bad(f"{field} must be a UUID", field=field) from None


def _key(k: str | None) -> str:
    if not k or not (8 <= len(k) <= 128):
        raise _bad("Idempotency-Key header (8-128 chars) is required")
    return k


def _bearer(h: str | None) -> str | None:
    return h[7:].strip() if h and h.lower().startswith("bearer ") else None


# ---------------------------------------------------------------- access helpers
def _user(conn: Conn, request: Request) -> JSON_T:
    u = auth.session_user(conn, request.cookies.get(COOKIE))
    if not u:
        raise ApiError(401, "unauthenticated", "login required")
    return u


def _grant(conn: Conn, user: JSON_T, project_id: Any, need: str = "viewer") -> str:
    g = conn.execute("select role from engine.project_grants where user_id = %s and project_id = %s", [user["id"], project_id]).fetchone()
    if not g:
        raise not_found("project")
    if need == "operator" and g["role"] != "operator":
        raise ApiError(403, "forbidden", "operator role required")
    return str(g["role"])


def _task_for(conn: Conn, user: JSON_T, task_id: str, need: str = "viewer") -> JSON_T:
    t = conn.execute("select * from engine.tasks where id = %s", [_uuid(task_id, "task")]).fetchone()
    if not t:
        raise not_found("task")
    try:
        _grant(conn, user, t["project_id"], need)
    except ApiError as e:
        raise (not_found("task") if e.status == 404 else e) from None
    return t


def _agent(conn: Conn, authorization: str | None, wind_down: bool = True) -> JSON_T:
    a = auth.runner_agent(conn, _bearer(authorization), wind_down=wind_down)
    if not a:
        raise ApiError(401, "unauthenticated", "runner identity required")
    return a


def attempt_json(a: JSON_T) -> JSON_T:
    return {"id": str(a["id"]), "task_id": str(a["task_id"]), "stage_kind": a["stage_kind"], "seq": a["seq"],
            "agent_id": str(a["agent_id"]) if a["agent_id"] else None, "lease_epoch": a["lease_epoch"], "state": a["state"],
            "lease_active": bool(a.get("lease_active")), "exit_code": a["exit_code"], "failure_class": a["failure_class"],
            "started_at": service.iso(a["started_at"]), "finished_at": service.iso(a["finished_at"])}


def run_json(r: JSON_T) -> JSON_T:
    return {"run_id": str(r["run_id"]), "case_ids": list(r["case_ids"]), "status": r["status"], "commit_sha": r["commit_sha"],
            "candidate_sha": r["candidate_sha"], "retry_index": 0, "stage": r["stage"], "imported_at": service.iso(r["imported_at"])}


# ---------------------------------------------------------------- app
def create_app(settings: Settings | None = None) -> FastAPI:
    cfg = settings or from_env()
    limiter = auth.RateLimiter(limit=60, window_s=60)
    sync = PlankaSync(cfg.db_dsn, Planka(cfg.planka_url, api_key=cfg.planka_api_key), cfg.reconcile_grace_s) if cfg.planka_url else None

    @asynccontextmanager
    async def lifespan(_: FastAPI):  # type: ignore[no-untyped-def]
        stop = None
        if cfg.background and sync is not None:
            await run_in_threadpool(workers.wait_db, cfg.db_dsn)
            stop = workers.start(cfg, sync)
        yield
        if stop is not None:
            stop.set()

    app = FastAPI(title="cc-engine", openapi_url=None, docs_url=None, redoc_url=None, lifespan=lifespan)

    @app.middleware("http")
    async def correlation(request: Request, call_next):  # type: ignore[no-untyped-def]
        request.state.cid = str(uuid.uuid4())
        resp = await call_next(request)
        resp.headers["X-Correlation-Id"] = request.state.cid
        resp.headers["X-Content-Type-Options"] = "nosniff"
        resp.headers["Cache-Control"] = "no-store"
        return resp

    def err(request: Request, status: int, code: str, message: str, details: JSON_T | None = None) -> JSONResponse:
        cid = getattr(request.state, "cid", str(uuid.uuid4()))
        return JSONResponse({"code": code, "message": message, "correlation_id": cid, **({"details": details} if details else {})},
                            status_code=status, headers={"X-Correlation-Id": cid})

    @app.exception_handler(ApiError)
    async def _api_error(request: Request, e: ApiError) -> JSONResponse:
        return err(request, e.status, e.code, e.message, e.details)

    @app.exception_handler(RequestValidationError)
    async def _validation(request: Request, e: RequestValidationError) -> JSONResponse:
        return err(request, 400, "validation_failed", "request body is not valid JSON of the expected shape")

    @app.exception_handler(StarletteHTTPException)
    async def _http(request: Request, e: StarletteHTTPException) -> JSONResponse:
        code = {401: "unauthenticated", 403: "forbidden", 404: "not_found", 405: "validation_failed"}.get(e.status_code, "internal")
        return err(request, e.status_code, code, "not found" if e.status_code == 404 else "request rejected")

    @app.exception_handler(Exception)
    async def _internal(request: Request, e: Exception) -> JSONResponse:
        log.exception("unhandled error (cid=%s)", getattr(request.state, "cid", "?"))
        return err(request, 500, "internal", "internal error")

    api = "/api/v1"

    # ------------------------------------------------------------ health / auth
    @app.get(f"{api}/health/live")
    def live() -> JSON_T:
        return {"status": "live"}

    @app.get(f"{api}/health/ready")
    def ready() -> Response:
        try:
            with tx(cfg.db_dsn) as conn:
                v = conn.execute("select version_num from engine.alembic_version").fetchone()
        except Exception:  # noqa: BLE001
            return JSONResponse({"status": "not_ready"}, status_code=503)
        return JSONResponse({"status": "ready", "schema": v["version_num"] if v else None})

    @app.post(f"{api}/auth/login")
    def login(request: Request, response: Response, body: Any = Body(...)) -> JSON_T:
        b = _shape(body, {"username": str, "password": str})
        if len(b["username"]) > 128 or len(b["password"]) > 256:
            raise _bad("field too long")
        if not limiter.allow(b["username"]):
            raise ApiError(429, "rate_limited", "too many login attempts; retry later")
        with tx(cfg.db_dsn) as conn:
            token = auth.login(conn, b["username"], b["password"], cfg.session_ttl_s)
            service.audit(conn, f"user:{b['username']}", "auth.login", "session", "ok" if token else "denied", request.state.cid)
        if not token:
            raise ApiError(401, "unauthenticated", "invalid username or password")
        response.set_cookie(COOKIE, token, max_age=cfg.session_ttl_s, httponly=True, samesite="strict", path="/")
        return {"username": b["username"]}

    @app.post(f"{api}/auth/logout")
    def logout(request: Request, response: Response) -> JSON_T:
        tok = request.cookies.get(COOKIE)
        if tok:
            import hashlib
            with tx(cfg.db_dsn) as conn:
                conn.execute("delete from engine.sessions where token_hash = %s", [hashlib.sha256(tok.encode()).hexdigest()])
        response.delete_cookie(COOKIE, path="/")
        return {"ok": True}

    # ------------------------------------------------------------ projects / tasks
    @app.get(f"{api}/projects")
    def projects(request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            rows = conn.execute("""select p.id, p.name, p.created_at,
                                     (select jsonb_object_agg(state, n) from (select state, count(*) n from engine.tasks t
                                       where t.project_id = p.id group by state) s) counts,
                                     (select max(updated_at) from engine.tasks t where t.project_id = p.id) last_updated
                                   from engine.projects p join engine.project_grants g on g.project_id = p.id and g.user_id = %s
                                   order by p.created_at desc limit 200""", [u["id"]]).fetchall()
            snap = conn.execute("select coalesce(max(aggregate_version), 0) v, count(*) n from engine.outbox").fetchone()
        items = [{"id": str(r["id"]), "name": r["name"], "progress": None, "counts": r["counts"] or {},
                  "last_updated": service.iso(r["last_updated"] or r["created_at"])} for r in rows]
        return {"items": items, "next_cursor": None, "snapshot_version": int(snap["n"]) if snap else 0}

    @app.get(f"{api}/projects/{{project_id}}/tasks")
    def list_tasks(project_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            pid = _uuid(project_id, "project")
            _grant(conn, u, pid)
            rows = conn.execute("select * from engine.tasks where project_id = %s order by created_at desc limit 200", [pid]).fetchall()
        return {"items": [service.task_json(t) for t in rows], "next_cursor": None}

    @app.post(f"{api}/projects/{{project_id}}/tasks", status_code=201)
    def create_task(project_id: str, request: Request, body: Any = Body(...), idempotency_key: str | None = Header(None)) -> JSON_T:
        key = _key(idempotency_key)
        b = _shape(body, {"title": str, "capability": str, "acceptance_policy": str},
                   {"priority": int, "pinned_agent": (str, type(None)), "requirement_ids": list, "retry_budget": int, "deadlines": dict})
        if not (1 <= len(b["title"]) <= 300) or not (0 <= b.get("priority", 2) <= 4) or not (1 <= b.get("retry_budget", 3) <= 3):
            raise _bad("field out of range")
        if b.get("pinned_agent") is not None:
            _valid_uuid(b["pinned_agent"], "pinned_agent")
        if "deadlines" in b:  # ADR-0011 §3: per-task execution policy
            dl = _shape(b["deadlines"], {}, {"inactivity_s": int, "total_s": int})
            if dl.get("inactivity_s", 600) < 10 or dl.get("total_s", 5400) < 20 or dl.get("total_s", 5400) > 86400:
                raise _bad("deadlines out of range (inactivity_s >= 10, 20 <= total_s <= 86400)")
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            pid = _uuid(project_id, "project")
            _grant(conn, u, pid, "operator")
            conn.execute("select id from engine.projects where id = %s for update", [pid])  # serializes creates per project
            digest, prev = service.idempotent(conn, f"create-task:{pid}:{u['id']}", key, b)
            if prev:
                return prev[1]
            t = service.create_task(conn, pid, b, u["id"], request.state.cid)
            resp = service.task_json(t)
            service.remember(conn, f"create-task:{pid}:{u['id']}", key, digest, 201, resp)
            service.audit(conn, f"user:{u['username']}", "task.create", f"task:{t['id']}", "ok", request.state.cid)
        return resp

    @app.get(f"{api}/tasks/{{task_id}}")
    def get_task(task_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            return service.task_json(_task_for(conn, _user(conn, request), task_id))

    @app.get(f"{api}/tasks/{{task_id}}/attempts")
    def list_attempts(task_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            t = _task_for(conn, _user(conn, request), task_id)
            rows = conn.execute("""select a.*, exists (select 1 from engine.leases l where l.attempt_id = a.id and l.released_at is null) lease_active
                                   from engine.attempts a where a.task_id = %s order by a.created_at desc, a.seq desc""", [t["id"]]).fetchall()
        return {"items": [attempt_json(a) for a in rows]}

    @app.post(f"{api}/tasks/{{task_id}}/commands")
    def command(task_id: str, request: Request, response: Response, body: Any = Body(...), idempotency_key: str | None = Header(None)) -> JSON_T:
        key = _key(idempotency_key)
        b = _shape(body, {"command": str, "expected_version": int}, {"agent_id": str, "reason": str})
        if b["command"] not in ("submit", "ready", "hold", "assign", "cancel", "retry", "replan") or b["expected_version"] < 1:
            raise _bad("invalid command or expected_version")
        if len(b.get("reason", "")) > 2000:
            raise _bad("reason too long")
        if "agent_id" in b:
            _valid_uuid(b["agent_id"], "agent_id")
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            t = _task_for(conn, u, task_id, "operator")
            status, resp = service.run_command(conn, t["id"], key, b, f"user:{u['username']}", request.state.cid)
        response.status_code = status
        return resp

    @app.get(f"{api}/tasks/{{task_id}}/test-runs")
    def task_runs(task_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            t = _task_for(conn, _user(conn, request), task_id)
            rows = conn.execute("""select r.* from engine.test_runs r join engine.test_run_links l on l.run_id = r.run_id
                                   where l.task_id = %s order by r.imported_at desc""", [t["id"]]).fetchall()
        return {"items": [run_json(r) for r in rows]}

    # ------------------------------------------------------------ approvals
    def _approval_for(conn: Conn, u: JSON_T, approval_id: str, need: str = "viewer") -> JSON_T:
        a = conn.execute("select * from engine.approvals where id = %s", [_uuid(approval_id, "approval")]).fetchone()
        if not a:
            raise not_found("approval")
        try:
            _grant(conn, u, a["project_id"], need)
        except ApiError as e:
            raise (not_found("approval") if e.status == 404 else e) from None
        return a

    @app.get(f"{api}/approvals/{{approval_id}}")
    def get_approval(approval_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            return service.approval_json(_approval_for(conn, _user(conn, request), approval_id))

    @app.post(f"{api}/approvals/{{approval_id}}/decision")
    def decide(approval_id: str, request: Request, body: Any = Body(...), idempotency_key: str | None = Header(None)) -> JSON_T:
        key = _key(idempotency_key)
        b = _shape(body, {"decision": str, "digest": str, "expected_version": int}, {"reason": str})
        if b["decision"] not in ("approve", "reject"):
            raise _bad("decision must be approve or reject")
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            a = _approval_for(conn, u, approval_id, "operator")
            _, resp = service.decide_approval(conn, a["id"], key, b, f"user:{u['username']}", request.state.cid)
        return resp

    # ------------------------------------------------------------ runner gateway
    @app.post(f"{api}/runner/claim")
    def runner_claim(request: Request, body: Any = Body(...), authorization: str | None = Header(None)) -> Response:
        b = _shape(body, {"agent_id": str})
        with tx(cfg.db_dsn) as conn:
            agent = _agent(conn, authorization, wind_down=False)  # an isolated identity gets no new work
            if _uuid(b["agent_id"], "agent") != str(agent["id"]):
                raise ApiError(403, "forbidden", "a runner may claim only for its own agent identity")
            got = runner_gateway.runner_claim(conn, agent, request.state.cid)
        return Response(status_code=204) if got is None else JSONResponse(got)

    @app.post(f"{api}/attempts/{{attempt_id}}/heartbeat")
    def heartbeat(attempt_id: str, body: Any = Body(...), authorization: str | None = Header(None)) -> JSON_T:
        b = _shape(body, {"epoch": int, "fencing_token": str, "seq": int})
        with tx(cfg.db_dsn) as conn:
            return runner_gateway.heartbeat(conn, _agent(conn, authorization), _uuid(attempt_id, "attempt"), b)

    @app.post(f"{api}/attempts/{{attempt_id}}/events", status_code=202)
    def attempt_events(attempt_id: str, request: Request, body: Any = Body(...), authorization: str | None = Header(None)) -> JSON_T:
        b = _shape(body, {"events": list})
        for e in b["events"]:
            _shape(e, {"attempt_id": str, "epoch": int, "seq": int, "kind": str, "at": str},
                   {"data": dict, "raw_ref": str, "failure_class": str})
            if e["kind"] not in ("started", "session", "message", "tool_start", "tool_end", "progress", "error", "finished", "unknown", "malformed"):
                raise _bad("unknown event kind", kind=e["kind"])
            if e["kind"] in ("unknown", "malformed") and not e.get("raw_ref"):
                raise _bad("unknown/malformed events need raw_ref")
            if e["kind"] == "finished" and "exit_code" not in (e.get("data") or {}):
                raise _bad("finished needs data.exit_code")
        with tx(cfg.db_dsn) as conn:
            return runner_gateway.events(conn, _agent(conn, authorization), _uuid(attempt_id, "attempt"), b["events"], request.state.cid)

    @app.post(f"{api}/attempts/{{attempt_id}}/finish")
    def attempt_finish(attempt_id: str, request: Request, body: Any = Body(...), authorization: str | None = Header(None),
                       idempotency_key: str | None = Header(None)) -> JSON_T:
        key = _key(idempotency_key)
        b = _shape(body, {"epoch": int, "fencing_token": str, "exit_code": int, "head_sha": (str, type(None))},
                   {"failure_class": (str, type(None)), "tree_clear": (bool, type(None))})
        with tx(cfg.db_dsn) as conn:
            return runner_gateway.finish(conn, _agent(conn, authorization), _uuid(attempt_id, "attempt"), key, b, request.state.cid)

    @app.post(f"{api}/attempts/{{attempt_id}}/recovery-report")
    def attempt_recovery(attempt_id: str, request: Request, body: Any = Body(...), authorization: str | None = Header(None),
                         idempotency_key: str | None = Header(None)) -> JSON_T:
        key = _key(idempotency_key)
        b = _shape(body, {"epoch": int, "fencing_token": str, "stopped": bool, "tree_clear": bool})
        with tx(cfg.db_dsn) as conn:
            return runner_gateway.recovery_report(conn, _agent(conn, authorization), _uuid(attempt_id, "attempt"), key, b, request.state.cid)

    # ------------------------------------------------------------ fleet (ADR-0011 §4)
    @app.get(f"{api}/agents")
    def list_agents(request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            rows = fleet.visible_agents(conn, _user(conn, request))
        return {"items": [fleet.agent_json(a) for a in rows]}

    @app.post(f"{api}/agents/{{agent_id}}/commands")
    def agent_command(agent_id: str, request: Request, body: Any = Body(...), idempotency_key: str | None = Header(None)) -> JSON_T:
        key = _key(idempotency_key)
        b = _shape(body, {"command": str}, {"reason": str})
        if b["command"] not in fleet.AGENT_COMMANDS or len(b.get("reason", "")) > 2000:
            raise _bad("command must be drain, enable, disable or quarantine")
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            aid = _uuid(agent_id, "agent")
            if not any(str(a["id"]) == aid for a in fleet.visible_agents(conn, u)):
                raise not_found("agent")
            if not fleet.is_fleet_admin(conn, u):
                raise ApiError(403, "forbidden", "fleet_admin role required")
            scope = f"agent-command:{aid}"
            conn.execute("select id from engine.agents where id = %s for update", [aid])
            digest, prev = service.idempotent(conn, scope, key, b)
            if prev:
                return prev[1]
            resp = fleet.agent_command(conn, aid, b["command"], f"user:{u['username']}", b.get("reason"), request.state.cid)
            service.remember(conn, scope, key, digest, 200, resp)
        return resp

    @app.get(f"{api}/attentions")
    def list_attentions(request: Request, state: str | None = None) -> JSON_T:
        if state is not None and state not in ("open", "acked", "resolved"):
            raise _bad("state must be open, acked or resolved")
        with tx(cfg.db_dsn) as conn:
            rows = fleet.visible_attentions(conn, _user(conn, request), state)
        return {"items": [fleet.attention_json(x) for x in rows]}

    @app.post(f"{api}/attentions/{{attention_id}}/ack")
    def ack_attention(attention_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            return fleet.ack_attention(conn, _user(conn, request), _uuid(attention_id, "attention"), request.state.cid)

    # ------------------------------------------------------------ Planka webhook / sync
    @app.post(f"{api}/integrations/planka/webhook", status_code=202)
    async def planka_webhook(request: Request, authorization: str | None = Header(None)) -> JSON_T:
        tok = _bearer(authorization) or ""
        if not cfg.webhook_token or not hmac.compare_digest(tok.encode(), cfg.webhook_token.encode()):
            raise ApiError(401, "unauthenticated", "invalid webhook credentials")
        raw = await request.body()
        if len(raw) > 2_000_000:
            raise _bad("payload too large")
        try:
            body = json.loads(raw)
        except ValueError:
            raise _bad("payload is not JSON") from None
        if not isinstance(body, dict) or not isinstance(body.get("event"), str) or not isinstance(body.get("data"), dict):
            raise _bad("payload must have event and data")
        key = sha256_hex(body)  # Planka 2.3.1 sends no delivery id (ADR-0010 §4)

        def store() -> bool:
            with tx(cfg.db_dsn) as conn:
                r = conn.execute("""insert into engine.inbox (source, dedup_key, event, payload) values ('planka', %s, %s, %s)
                                    on conflict do nothing returning dedup_key""", [key, body["event"], Jsonb(body)]).fetchone()
            return r is not None

        fresh = await run_in_threadpool(store)
        return {"accepted": True, "duplicate": not fresh}

    @app.get(f"{api}/sync/status")
    def sync_status(request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            _user(conn, request)
            s = conn.execute("""select last_reconciled_at, last_error, extract(epoch from now() - last_reconciled_at) lag
                                from engine.sync_state where id = 1""").fetchone()
        s = must(s)
        lag = float(s["lag"]) if s["lag"] is not None else None
        live = lag is not None and lag <= cfg.live_window_s and not s["last_error"]
        return {"state": "live" if live else "stale", "last_reconciled_at": service.iso(s["last_reconciled_at"]), "lag_seconds": lag}

    # ------------------------------------------------------------ test runs / evidence (read side, W7)
    def _run_for(conn: Conn, u: JSON_T, run_id: str) -> JSON_T:
        r = conn.execute("""select r.* from engine.test_runs r where r.run_id = %s and exists (
                              select 1 from engine.test_run_links l join engine.project_grants g on g.project_id = l.project_id
                              where l.run_id = r.run_id and g.user_id = %s)""", [_uuid(run_id, "test run"), u["id"]]).fetchone()
        if not r:
            raise not_found("test run")
        return r

    @app.get(f"{api}/test-runs")
    def list_runs(request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            rows = conn.execute("""select distinct r.* from engine.test_runs r join engine.test_run_links l on l.run_id = r.run_id
                                   join engine.project_grants g on g.project_id = l.project_id and g.user_id = %s
                                   order by r.imported_at desc limit 200""", [u["id"]]).fetchall()
        return {"items": [run_json(r) for r in rows]}

    @app.get(f"{api}/test-runs/{{run_id}}")
    def get_run(run_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            return run_json(_run_for(conn, _user(conn, request), run_id))

    @app.get(f"{api}/test-runs/{{run_id}}/evidence")
    def run_evidence(run_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            return dict(_run_for(conn, _user(conn, request), run_id)["manifest"])

    # ------------------------------------------------------------ web (same origin)
    if (WEB_DIR / "index.html").exists():
        if (WEB_DIR / "assets").is_dir():
            app.mount("/assets", StaticFiles(directory=WEB_DIR / "assets"), name="assets")

        @app.get("/{path:path}", include_in_schema=False)
        def spa(path: str) -> Response:
            if path.startswith("api/"):
                raise not_found()
            return FileResponse(WEB_DIR / "index.html", headers={"Cache-Control": "no-store"})

    return app


def app_factory() -> FastAPI:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    return create_app()
