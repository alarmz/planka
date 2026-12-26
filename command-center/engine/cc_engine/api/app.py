"""Engine API v1 (contracts/openapi/engine-v1.yaml) + same-origin Command Center web (ADR-0010 §1).

Request handling rules (SPEC §4): every mutating call validates identity, project grant, version and Idempotency-Key and
goes through cc_engine.domain.service; errors use error.schema.json and never contain secrets; resources of projects the
caller cannot see are 404.
"""
from __future__ import annotations

import asyncio
import hmac
import json
import logging
import os
import re
import time
import urllib.parse
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI, Header, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from psycopg.types.json import Jsonb
from starlette.exceptions import HTTPException as StarletteHTTPException

from cc_engine import auth, workers
from cc_engine.adapters.planka.client import Planka
from cc_engine.adapters.planka.sync import PlankaSync
from cc_engine.api import p2, pm
from cc_engine.config import Settings, from_env
from cc_engine.db.conn import Conn, must, tx
from cc_engine.domain import (
    access,
    attachments,
    deps,
    events,
    fleet,
    gitflow,
    gitlab_flow,
    overview,
    pipeline,
    questions,
    repos,
    runner_gateway,
    service,
    specs,
    testcenter,
)
from cc_engine.domain.canonical import sha256_hex
from cc_engine.domain.errors import ApiError, conflict, not_found
from cc_engine.evidence import store as evstore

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
def _ad_standing(request: Request, u: JSON_T) -> bool:
    """ADR-0023 §2.3: an AD account is asked of the directory again once per CC_AD_RECHECK_S (ad_login.recheck decides
    whether it is due). False: the directory says the account is gone or disabled and its sessions are now revoked - in a
    transaction of its own, so that the revocation commits although the caller's request ends in 401. Local accounts and
    an Engine without AD are never asked."""
    if u.get("auth_source") != "ad":
        return True
    from cc_engine.domain import ad, ad_login
    settings = ad.settings_from_env()
    if settings is None:
        return True
    with tx(request.app.state.db_dsn) as own:
        return bool(ad_login.recheck(own, settings, u))


def _user(conn: Conn, request: Request) -> JSON_T:
    if _bearer(request.headers.get("authorization")):
        raise ApiError(401, "unauthenticated", "session required")
    u = auth.session_user(conn, request.cookies.get(COOKIE))
    if not u:
        raise ApiError(401, "unauthenticated", "login required")
    if not _ad_standing(request, u):
        raise ApiError(401, "unauthenticated", "login required")
    if u.get("must_change_password") is True and request.url.path not in ("/api/v1/me", "/api/v1/auth/change-password", "/api/v1/auth/logout"):
        raise ApiError(403, "password_change_required", "change your password first")
    return u


def _grant(conn: Conn, user: JSON_T, project_id: Any, need: str = "viewer") -> str:
    return access.require(conn, user, project_id, need)


def _task_for(conn: Conn, user: JSON_T, task_id: str, need: str = "viewer") -> JSON_T:
    t = conn.execute("select * from engine.tasks where id = %s", [_uuid(task_id, "task")]).fetchone()
    if not t:
        raise not_found("task")
    try:
        _grant(conn, user, t["project_id"], need)
    except ApiError as e:
        raise (not_found("task") if e.status == 404 else e) from None
    return t


def _task_question_fields(conn: Conn, tasks: list[JSON_T]) -> list[JSON_T]:
    waiting = [task["id"] for task in tasks if task["state"] == "NEEDS_ATTENTION"]
    rows = conn.execute("select id, task_id from engine.task_questions where state = 'open' and task_id = any(%s::uuid[])",
                        [waiting]).fetchall() if waiting else []
    open_ids = {str(row["task_id"]): str(row["id"]) for row in rows}
    return [{**task, "open_question_id": open_ids.get(task["id"])} for task in tasks]


def _attention_kinds(conn: Conn, items: list[JSON_T]) -> list[JSON_T]:
    if not items:
        return items
    rows = conn.execute("select id, kind from engine.attentions where id = any(%s::uuid[])",
                        [[item["id"] for item in items]]).fetchall()
    kinds = {str(row["id"]): row["kind"] for row in rows}
    return [{**item, "kind": kinds.get(item["id"], "fault")} for item in items]


def _add_pinned_agent_names(conn: Conn, tasks: list[JSON_T]) -> None:
    ids = {task["pinned_agent"] for task in tasks if task["pinned_agent"] is not None}
    names = {}
    if ids:
        projects = {task["project_id"] for task in tasks}
        rows = conn.execute("""select a.id, a.unix_user, ap.project_id
                               from engine.agents a join engine.agent_projects ap on ap.agent_id = a.id
                               where a.id = any(%s::uuid[]) and ap.project_id = any(%s::uuid[])""", [list(ids), list(projects)]).fetchall()
        names = {(str(row["id"]), str(row["project_id"])): row["unix_user"] for row in rows}
    for task in tasks:
        task["pinned_agent_unix_user"] = names.get((task["pinned_agent"], task["project_id"]))


def _task_extras(conn: Conn, tasks: list[JSON_T]) -> list[JSON_T]:
    """Derived Task fields of ADR-0020 (open_question_id) and ADR-0021 (pinned_agent_unix_user)."""
    out = _task_question_fields(conn, tasks)
    _add_pinned_agent_names(conn, out)
    return out


def _agent(conn: Conn, authorization: str | None, wind_down: bool = True) -> JSON_T:
    a = auth.runner_agent(conn, _bearer(authorization), wind_down=wind_down)
    if not a:
        raise ApiError(401, "unauthenticated", "runner identity required")
    return a


def attempt_json(a: JSON_T) -> JSON_T:
    return {"guidance_revision": a["guidance_revision"],
            "id": str(a["id"]), "task_id": str(a["task_id"]), "stage_kind": a["stage_kind"], "seq": a["seq"],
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
    sync = (PlankaSync(cfg.db_dsn, Planka(cfg.planka_url, api_key=cfg.planka_api_key), cfg.reconcile_grace_s, cfg.public_url)
            if cfg.planka_url else None)

    @asynccontextmanager
    async def lifespan(_: FastAPI):  # type: ignore[no-untyped-def]
        stop = None
        if cfg.background and sync is not None:
            await run_in_threadpool(workers.wait_db, cfg.db_dsn)
            stop = workers.start(cfg, sync)
        yield
        if stop is not None:
            stop.set()

    # SPEC §11 (internal review S10): the app loads only its own bundle; inline style attributes are used by React
    SPA_CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; "
               "connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    app = FastAPI(title="cc-engine", openapi_url=None, docs_url=None, redoc_url=None, lifespan=lifespan)
    app.state.db_dsn = cfg.db_dsn   # _user re-checks AD accounts in a transaction of its own

    public_origin = cfg.public_url.rstrip("/") if cfg.public_url else None

    @app.middleware("http")
    async def correlation(request: Request, call_next):  # type: ignore[no-untyped-def]
        request.state.cid = str(uuid.uuid4())
        origin = request.headers.get("origin")
        if origin and request.method not in ("GET", "HEAD", "OPTIONS") and request.url.path.startswith("/api/"):
            # SPEC §11 CSRF (internal review S10): a browser write from another origin (e.g. Planka on another port, which the
            # SameSite cookie does not separate) is refused; non-browser clients send no Origin
            own = f"{request.url.scheme}://{request.headers.get('host', '')}"
            if origin not in (own, public_origin):
                cid = request.state.cid
                return JSONResponse({"code": "cross_origin", "message": "cross-origin write refused", "correlation_id": cid},
                                    status_code=403, headers={"X-Correlation-Id": cid})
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
        from cc_engine.domain import ad
        ad_settings = ad.settings_from_env()
        # With AD on, `alice`, `CORP\alice` and `alice@corp` are one account and share one budget (ADR-0023 §2.1).
        if not limiter.allow(ad.normalize(b["username"]) if ad_settings is not None else b["username"]):
            raise ApiError(429, "rate_limited", "too many login attempts; retry later")
        who = "user:(invalid name)" if "\x00" in b["username"] else f"user:{b['username']}"   # PostgreSQL text holds no NUL
        try:
            with tx(cfg.db_dsn) as conn:
                token = auth.login(conn, b["username"], b["password"], cfg.session_ttl_s, ad_settings=ad_settings)
                service.audit(conn, who, "auth.login", "session", "ok" if token else "denied", request.state.cid)
        except ad.AdUnavailable:
            # ADR-0023 §2.1: an outage is not a wrong password. Local accounts never get here (auth.login asks AD only for
            # names that are not local accounts).
            with tx(cfg.db_dsn) as conn:
                service.audit(conn, who, "auth.login", "session", "ad_unavailable", request.state.cid)
            raise ApiError(503, "ad_unavailable", "AD cannot be reached right now; try again later") from None
        if not token:
            raise ApiError(401, "unauthenticated", "invalid username or password")
        response.set_cookie(COOKIE, token, max_age=cfg.session_ttl_s, httponly=True, samesite="strict", path="/")
        return {"username": b["username"]}

    @app.post(f"{api}/auth/change-password")
    def change_password(request: Request, body: Any = Body(None)) -> JSON_T:
        import hashlib

        from cc_engine.domain import users

        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            b = _shape(body, {"expected_version": int, "current_password": str, "new_password": str})
            row = users.lock_user(conn, u["id"], b["expected_version"])
            if row["auth_source"] != "local":
                raise conflict("external_account", "AD passwords cannot be changed here")
            users.validate_password(b["new_password"])
            if b["new_password"] == b["current_password"]:
                raise _bad("choose a different password")
            stored = must(conn.execute("select password_hash from engine.users where id=%s", [u["id"]]).fetchone())
            if not stored["password_hash"] or not auth.verify_password(b["current_password"], stored["password_hash"]):
                raise ApiError(403, "forbidden", "current password incorrect")
            conn.execute("update engine.users set password_hash=%s,must_change_password=false,version=version+1 where id=%s",
                         [auth.hash_password(b["new_password"]), u["id"]])
            conn.execute("delete from engine.sessions where user_id=%s and token_hash<>%s",
                         [u["id"], hashlib.sha256(request.cookies[COOKIE].encode()).hexdigest()])
            users.record(conn, f"user:{u['username']}", "user.change_password", f"user:{u['id']}",
                         row["must_change_password"], False, request.state.cid)
            return {"version": row["version"] + 1, "must_change_password": False}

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
    def projects(request: Request, cursor: str | None = None) -> JSON_T:
        # paged by offset (PM-R5 #8): the 201st project a person may see must still be reachable
        if cursor is not None and not re.fullmatch(r"p[0-9]{1,9}", cursor):
            raise _bad("cursor is not valid")
        offset = int(cursor[1:]) if cursor else 0
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            rows = conn.execute("""select p.id, p.name, p.created_at,
                                     (select jsonb_object_agg(state, n) from (select state, count(*) n from engine.tasks t
                                       where t.project_id = p.id group by state) s) counts,
                                     (select max(updated_at) from engine.tasks t where t.project_id = p.id) last_updated
                                   from engine.projects p join engine.project_grants g on g.project_id = p.id and g.user_id = %s
                                   order by p.created_at desc, p.id limit 201 offset %s""", [u["id"], offset]).fetchall()
            more, rows = len(rows) > 200, rows[:200]
            # Only the events of projects this person may see are counted: the count of the whole outbox told someone
            # with no grant at all how busy everybody else's projects are (review P2-RE4 #10).
            snap = conn.execute("""select count(*) n from engine.outbox o
                                   where o.project_id in (select project_id from engine.project_grants where user_id = %s)""",
                                [u["id"]]).fetchone()
        items = [{"id": str(r["id"]), "name": r["name"], "progress": None, "counts": r["counts"] or {},
                  "last_updated": service.iso(r["last_updated"] or r["created_at"])} for r in rows]
        return {"items": items, "next_cursor": f"p{offset + 200}" if more else None, "snapshot_version": int(snap["n"]) if snap else 0}

    @app.get(f"{api}/projects/{{project_id}}/tasks")
    def list_tasks(project_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            pid = _uuid(project_id, "project")
            _grant(conn, u, pid)
            rows = conn.execute("select * from engine.tasks where project_id = %s order by created_at desc limit 200", [pid]).fetchall()
            return {"items": _task_extras(conn, [service.task_json(t) for t in rows]), "next_cursor": None}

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
            resp = _task_extras(conn, [service.task_json(t)])[0]
            service.remember(conn, f"create-task:{pid}:{u['id']}", key, digest, 201, resp)
            service.audit(conn, f"user:{u['username']}", "task.create", f"task:{t['id']}", "ok", request.state.cid)
        return resp

    @app.get(f"{api}/tasks/{{task_id}}")
    def get_task(task_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            task = service.task_json(_task_for(conn, _user(conn, request), task_id))
            return _task_extras(conn, [task])[0]

    @app.get(f"{api}/tasks/{{task_id}}/questions")
    def list_questions(task_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            user = _user(conn, request)
            task = _task_for(conn, user, task_id)
            role = access.role_in(conn, user, task["project_id"])
            rows = questions.list_for_task(conn, task["id"])
            return {"items": [questions.question_json({
                **q, "can_answer": task["state"] == "NEEDS_ATTENTION" and q["state"] == "open"
                and (role == "owner" or (role == "operator" and not q["requires_owner"])),
            }) for q in rows]}

    @app.post(f"{api}/tasks/{{task_id}}/questions/{{question_id}}/answer")
    def answer_question(task_id: str, question_id: str, request: Request, response: Response,
                        body: Any = Body(...), idempotency_key: str | None = Header(None)) -> JSON_T:
        key = _key(idempotency_key)
        with tx(cfg.db_dsn) as conn:
            user = _user(conn, request)
            task = _task_for(conn, user, task_id, "operator")
            try:
                b = _shape(body, {"expected_version": int}, {"selected": list, "text": (str, type(None)), "spec_change": bool})
            except ApiError as error:
                raise ApiError(422, error.code, error.message, error.details) from None
            status, result = questions.answer(conn, user, task["id"], _uuid(question_id, "question"), b, key, request.state.cid)
        response.status_code = status
        return result

    @app.get(f"{api}/tasks/{{task_id}}/eligible-agents")
    def eligible_agents(task_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            task = _task_for(conn, _user(conn, request), task_id)
            return {"items": fleet.eligible_agents(conn, task), "pinned_agent": str(task["pinned_agent"]) if task["pinned_agent"] else None}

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
        b = _shape(body, {"command": str, "expected_version": int}, {"agent_id": (str, type(None)), "reason": str})
        if b["command"] not in ("submit", "ready", "hold", "assign", "cancel", "retry", "replan", "restore_card") or b["expected_version"] < 1:
            raise _bad("invalid command or expected_version")
        if len(b.get("reason", "")) > 2000:
            raise _bad("reason too long")
        if "agent_id" in b and (b["agent_id"] is not None or b["command"] != "assign"):
            _valid_uuid(b["agent_id"], "agent_id")
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            need = "owner" if b["command"] == "restore_card" else "operator"  # a deleted card is an owner decision (ADR-0012 §10)
            t = _task_for(conn, u, task_id, need)
            role = access.role_in(conn, u, t["project_id"])
            status, resp = service.run_command(conn, t["id"], key, b, f"user:{u['username']} (role {role})", request.state.cid)
        response.status_code = status
        return resp

    # ------------------------------------------------------------ Git broker view / controlled revert (ADR-0018 §4)
    @app.get(f"{api}/tasks/{{task_id}}/git")
    def task_git(task_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            t = _task_for(conn, _user(conn, request), task_id)
            kind = gitflow.binding(conn, t["project_id"])
            ci = gitlab_flow.ci_status(conn, t) if kind == "gitlab" else None
            ops = conn.execute("""select op_key, kind, state, tries, last_error, result, created_at, updated_at from engine.git_ops
                                  where task_id = %s order by seq""", [t["id"]]).fetchall() if kind == "gitlab" else []
            tg = repos.target_of_project(conn, t["project_id"]) if kind == "gitlab" else None
        public = str((tg or {}).get("public_url") or "").rstrip("/")
        path = str((tg or {}).get("project_path") or "")
        mr = t.get("mr_iid")
        return {"binding": kind, "candidate_sha": t.get("candidate_sha"), "target_sha": t.get("target_sha"),
                "candidate_ref": t.get("candidate_ref"), "mr_iid": mr,
                "mr_url": f"{public}/{path}/-/merge_requests/{mr}" if (public and mr) else None,
                "ci": ({"pipeline_id": ci["pipeline_id"], "status": ci["status"], "source": ci["source"], "candidate_sha": ci["candidate_sha"],
                        "updated_at": ci["updated_at"].isoformat()} if ci else None),
                "ops": [{"op_key": o["op_key"], "kind": o["kind"], "state": o["state"], "tries": o["tries"], "last_error": o["last_error"],
                         "result": o["result"], "created_at": o["created_at"].isoformat(), "updated_at": o["updated_at"].isoformat()} for o in ops],
                "merge_result": t.get("merge_result")}

    @app.post(f"{api}/tasks/{{task_id}}/git/revert", status_code=202)
    def task_git_revert(task_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            t = _task_for(conn, u, task_id, "owner")   # a release decision (SPEC §6.2): owner only
            t = service.lock_task(conn, t["id"])
            return gitlab_flow.request_revert(conn, t, f"user:{u['username']} (role owner)", request.state.cid)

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
    def decide(approval_id: str, request: Request, body: Any = Body(...), idempotency_key: str | None = Header(None)) -> Any:
        key = _key(idempotency_key)
        b = _shape(body, {"decision": str, "digest": str, "expected_version": int}, {"reason": str})
        if b["decision"] not in ("approve", "reject"):
            raise _bad("decision must be approve or reject")
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            a = _approval_for(conn, u, approval_id, "operator")
            if a["subject"].startswith("merge:"):  # ADR-0012 §5 / ADR-0013: owner-only, bound to the validated candidate
                status, resp = pipeline.decide_merge(conn, u, a, key, b, request.state.cid)
            else:
                if a["subject"].startswith("spec_revision:"):
                    raise conflict("version_conflict", "specification revisions are approved through /spec-revisions/{id}/approve")
                _grant(conn, u, a["project_id"], "owner")  # SPEC §3.1: the Project Owner approves; never the author (review S2)
                status, resp = service.decide_approval(conn, a["id"], key, b, f"user:{u['username']}", request.state.cid,
                                                       approver_id=u["id"], approver_role="owner")
        if status >= 400:  # committed state change (merge: target moved → re-validation), reported as an error
            return err(request, status, resp["code"], resp["message"], resp.get("details"))
        if status == 202:  # ADR-0018 §4: approve recorded, the GitLab merge is queued for the broker
            return JSONResponse(resp, status_code=202)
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
        b = _shape(body, {"events": list, "fencing_token": str})  # SPEC §5.1: events are fenced like heartbeat/finish (review E6)
        for e in b["events"]:
            _shape(e, {"attempt_id": str, "epoch": int, "seq": int, "kind": str, "at": str},
                   {"data": dict, "raw_ref": str, "failure_class": str})
            if e["kind"] not in ("started", "session", "message", "tool_start", "tool_end", "progress", "error", "finished", "unknown",
                                 "malformed", "question"):
                raise _bad("unknown event kind", kind=e["kind"])
            if e["kind"] in ("unknown", "malformed") and not e.get("raw_ref"):
                raise _bad("unknown/malformed events need raw_ref")
            if e["kind"] == "finished" and "exit_code" not in (e.get("data") or {}):
                raise _bad("finished needs data.exit_code")
        with tx(cfg.db_dsn) as conn:
            return runner_gateway.events(conn, _agent(conn, authorization), _uuid(attempt_id, "attempt"), b["events"], request.state.cid,
                                         b["fencing_token"])

    @app.post(f"{api}/attempts/{{attempt_id}}/finish")
    def attempt_finish(attempt_id: str, request: Request, body: Any = Body(...), authorization: str | None = Header(None),
                       idempotency_key: str | None = Header(None)) -> JSON_T:
        key = _key(idempotency_key)
        b = _shape(body, {"epoch": int, "fencing_token": str, "exit_code": int, "head_sha": (str, type(None))},
                   {"failure_class": (str, type(None)), "tree_clear": (bool, type(None)), "verdict": (str, type(None)), "findings": list,
                    "bundle_b64": str, "bundle_sha256": str, "candidate_sha": (str, type(None)), "workspace_untouched": bool,
                    "evidence_refs": list, "outcome": str})
        if "outcome" in b and b["outcome"] != "needs_input":
            raise _bad("unknown outcome")
        if b.get("verdict") is not None and b["verdict"] not in ("accept", "changes_requested", "pass", "fail"):  # ADR-0012 §5
            raise _bad("unknown verdict")
        if len(b.get("findings", [])) > 50 or not all(isinstance(f, dict) for f in b.get("findings", [])):
            raise _bad("findings must be at most 50 objects")
        if len(b.get("evidence_refs", [])) > 20 or not all(isinstance(r, str) and len(r) <= 200 for r in b.get("evidence_refs", [])):
            raise _bad("evidence_refs must be at most 20 strings")
        with tx(cfg.db_dsn) as conn:
            return runner_gateway.finish(conn, _agent(conn, authorization), _uuid(attempt_id, "attempt"), key, b, request.state.cid)

    @app.post(f"{api}/attempts/{{attempt_id}}/source")
    def attempt_source(attempt_id: str, body: Any = Body(...), authorization: str | None = Header(None)) -> JSON_T:
        """ADR-0013 §1: the attempt's read-only source bundle (dev: main at the pinned base; stages: the candidate)."""
        b = _shape(body, {"epoch": int, "fencing_token": str})
        with tx(cfg.db_dsn) as conn:
            return runner_gateway.source(conn, _agent(conn, authorization), _uuid(attempt_id, "attempt"), b)

    @app.post(f"{api}/attempts/{{attempt_id}}/instructions")
    def attempt_instructions(attempt_id: str, body: Any = Body(...), authorization: str | None = Header(None)) -> JSON_T:
        """ADR-0027: the task text for a live provider (title, approved specification, findings to fix)."""
        b = _shape(body, {"epoch": int, "fencing_token": str})
        with tx(cfg.db_dsn) as conn:
            return runner_gateway.instructions(conn, _agent(conn, authorization), _uuid(attempt_id, "attempt"), b)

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
            return {"items": [{**fleet.attention_json(x), "kind": x["kind"]} for x in rows]}

    @app.post(f"{api}/attentions/{{attention_id}}/resolve")
    def resolve_attention(attention_id: str, request: Request, body: Any = Body(None)) -> JSON_T:
        b = _shape(body or {}, {}, {"reason": str})
        if len(b.get("reason", "")) > 2000:
            raise _bad("reason too long")
        with tx(cfg.db_dsn) as conn:
            result = fleet.resolve_attention(conn, _user(conn, request), _uuid(attention_id, "attention"), b.get("reason"), request.state.cid)
            return _attention_kinds(conn, [result])[0]

    @app.post(f"{api}/attentions/{{attention_id}}/ack")
    def ack_attention(attention_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            result = fleet.ack_attention(conn, _user(conn, request), _uuid(attention_id, "attention"), request.state.cid)
            return _attention_kinds(conn, [result])[0]

    # ------------------------------------------------------------ overview / graph / dependencies (ADR-0012 §4, §6)
    @app.get(f"{api}/dashboard")
    def get_dashboard(request: Request, project_id: str | None = None, state: str | None = None, priority: int | None = None,
                      agent_id: str | None = None, owner: str | None = None) -> JSON_T:
        if state is not None and state not in overview.STATES:
            raise _bad("unknown state filter")
        if priority is not None and not 0 <= priority <= 4:
            raise _bad("priority filter out of range")
        f = {"project_id": _valid_uuid(project_id, "project_id") if project_id else None, "state": state, "priority": priority,
             "agent_id": _valid_uuid(agent_id, "agent_id") if agent_id else None, "owner": owner[:128] if owner else None}
        with tx(cfg.db_dsn) as conn:
            result = overview.dashboard(conn, _user(conn, request), f)
            result["attention"] = _attention_kinds(conn, result["attention"])
            return result

    @app.get(f"{api}/projects/{{project_id}}/graph")
    def project_graph(project_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            pid = _uuid(project_id, "project")
            _grant(conn, _user(conn, request), pid)
            result = deps.graph(conn, pid)
            result["nodes"] = _task_extras(conn, result["nodes"])
            return result

    @app.put(f"{api}/tasks/{{task_id}}/dependencies")
    def put_dependencies(task_id: str, request: Request, body: Any = Body(...), idempotency_key: str | None = Header(None)) -> JSON_T:
        key = _key(idempotency_key)
        b = _shape(body, {"prerequisite_ids": list, "expected_version": int})
        if len(b["prerequisite_ids"]) > 50 or not all(isinstance(x, str) for x in b["prerequisite_ids"]):
            raise _bad("prerequisite_ids must be at most 50 task ids")
        ids = list(dict.fromkeys(_valid_uuid(x, "prerequisite_ids") for x in b["prerequisite_ids"]))
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            t = _task_for(conn, u, task_id, "operator")
            scope = f"deps:{t['id']}"
            digest, prev = service.idempotent(conn, scope, key, b)
            if prev:
                return prev[1]
            new = deps.set_dependencies(conn, t, ids, b["expected_version"], f"user:{u['username']}", request.state.cid,
                                        access.visible_projects(conn, u))
            resp = _task_extras(conn, [service.task_json(new)])[0]
            service.remember(conn, scope, key, digest, 200, resp)
        return resp

    # ------------------------------------------------------------ Specification Studio (ADR-0012 §2, §3)
    @app.post(f"{api}/projects/{{project_id}}/specs", status_code=201)
    def create_spec(project_id: str, request: Request, body: Any = Body(...)) -> JSON_T:
        b = _shape(body, {"title": str})
        if not 1 <= len(b["title"].strip()) <= 200:
            raise _bad("title must be 1-200 characters")
        with tx(cfg.db_dsn) as conn:
            return specs.create_spec(conn, _user(conn, request), _uuid(project_id, "project"), b["title"].strip(), request.state.cid)

    @app.get(f"{api}/projects/{{project_id}}/specs")
    def list_specs(project_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            pid = _uuid(project_id, "project")
            _grant(conn, _user(conn, request), pid)
            rows = conn.execute("select * from engine.specs where project_id = %s order by created_at desc limit 200", [pid]).fetchall()
        return {"items": [specs.spec_json(r) for r in rows]}

    @app.get(f"{api}/specs/{{spec_id}}")
    def get_spec(spec_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            sp = specs.spec_for(conn, u, _uuid(spec_id, "spec"))
            return {**specs.spec_json(sp), "role": access.role_in(conn, u, sp["project_id"])}

    @app.get(f"{api}/specs/{{spec_id}}/messages")
    def list_messages(spec_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            sp = specs.spec_for(conn, _user(conn, request), _uuid(spec_id, "spec"))
            rows = conn.execute("select * from engine.spec_messages where spec_id = %s order by seq", [sp["id"]]).fetchall()
            return {"items": specs.with_attachments(conn, [specs.message_json(m) for m in rows])}

    @app.post(f"{api}/specs/{{spec_id}}/messages", status_code=201)
    def post_message(spec_id: str, request: Request, body: Any = Body(...)) -> JSON_T:
        b = _shape(body, {"body_markdown": str}, {"attachment_ids": list})
        if not 1 <= len(b["body_markdown"]) <= 20000 or len(b.get("attachment_ids", [])) > 10:
            raise _bad("message must be 1-20000 characters with at most 10 attachments")
        b["attachment_ids"] = [_valid_uuid(x, "attachment_ids") for x in b.get("attachment_ids", [])]
        with tx(cfg.db_dsn) as conn:
            return {"items": specs.post_message(conn, _user(conn, request), _uuid(spec_id, "spec"), b, request.state.cid)}

    @app.post(f"{api}/specs/{{spec_id}}/revisions", status_code=201)
    def create_revision(spec_id: str, request: Request, body: Any = Body(...)) -> JSON_T:
        b = _shape(body, {"content_markdown": str}, {"attachment_ids": list, "proposal": dict})
        if len(b["content_markdown"]) > 200_000 or len(b.get("attachment_ids", [])) > 20:
            raise _bad("revision too large")
        b["attachment_ids"] = [_valid_uuid(x, "attachment_ids") for x in b.get("attachment_ids", [])]
        with tx(cfg.db_dsn) as conn:
            return specs.create_revision(conn, _user(conn, request), _uuid(spec_id, "spec"), b, request.state.cid)

    @app.get(f"{api}/specs/{{spec_id}}/revisions")
    def list_revisions(spec_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            sp = specs.spec_for(conn, _user(conn, request), _uuid(spec_id, "spec"))
            rows = conn.execute("select * from engine.spec_revisions where spec_id = %s order by revision", [sp["id"]]).fetchall()
            mats = {r["revision_id"]: r["task_ids"] for r in conn.execute(
                "select revision_id, task_ids from engine.materializations where revision_id = any(%s)", [[r["id"] for r in rows]]).fetchall()}
        return {"items": [{**specs.revision_json(r), "materialized_task_ids": [str(x) for x in mats.get(r["id"], [])]} for r in rows]}

    @app.get(f"{api}/spec-revisions/{{revision_id}}")
    def get_revision(revision_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            return specs.revision_json(specs.revision_for(conn, _user(conn, request), _uuid(revision_id, "spec revision")))

    @app.post(f"{api}/spec-revisions/{{revision_id}}/approve")
    def approve_revision(revision_id: str, request: Request, body: Any = Body(...)) -> JSON_T:
        b = _shape(body, {"decision": str, "digest": str, "expected_version": int}, {"reason": str})
        if b["decision"] not in ("approve", "reject") or len(b.get("reason", "")) > 2000:
            raise _bad("decision must be approve or reject")
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            rid = _uuid(revision_id, "spec revision")
            specs.revision_for(conn, u, rid)  # 404 for a project the caller cannot see
            return specs.approve(conn, u, rid, b, request.state.cid)

    @app.post(f"{api}/spec-revisions/{{revision_id}}/materialize")
    def materialize(revision_id: str, request: Request, body: Any = Body(...), idempotency_key: str | None = Header(None)) -> JSON_T:
        key = _key(idempotency_key)
        b = _shape(body, {"proposal_digest": str}, {"expected_version": int})
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            rid = _uuid(revision_id, "spec revision")
            specs.revision_for(conn, u, rid, "operator")
            scope = f"materialize:{rid}"
            digest, prev = service.idempotent(conn, scope, key, b)
            if prev:
                return prev[1]
            resp = specs.materialize(conn, u, rid, b, request.state.cid)
            resp["items"] = _task_extras(conn, resp["items"])
            service.remember(conn, scope, key, digest, 200, resp)
        return resp

    # ------------------------------------------------------------ attachments (ADR-0012 §8)
    @app.post(f"{api}/projects/{{project_id}}/attachments", status_code=201)
    async def upload_attachment(project_id: str, request: Request, x_filename: str | None = Header(None),
                                content_type: str | None = Header(None)) -> JSON_T:
        pid = _uuid(project_id, "project")
        name = urllib.parse.unquote(x_filename or "")[:1000]
        buf = bytearray()
        too_big = False
        seen = 0
        async for chunk in request.stream():  # read to the end (so the client gets the 413), keep at most MAX_BYTES + 1
            seen += len(chunk)
            if seen > 8 * attachments.MAX_BYTES:
                break
            if not too_big:
                buf.extend(chunk)
                if len(buf) > attachments.MAX_BYTES:
                    too_big = True
                    buf.clear()

        def store() -> JSON_T:
            with tx(cfg.db_dsn) as conn:
                u = _user(conn, request)
                access.require(conn, u, pid, "operator")
                if too_big:
                    raise attachments.AttachmentRejected(413, "too_large", f"{attachments.sanitize_filename(name)}: larger than 5 MiB")
                return attachments.store(conn, u, pid, name, content_type or "", bytes(buf), request.state.cid)

        return await run_in_threadpool(store)

    @app.get(f"{api}/attachments/{{attachment_id}}")
    def attachment_meta(attachment_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            a, _ = attachments.read(conn, _user(conn, request), _uuid(attachment_id, "attachment"))
        return attachments.attachment_json(a)

    @app.get(f"{api}/attachments/{{attachment_id}}/content")
    def attachment_content(attachment_id: str, request: Request) -> Response:
        with tx(cfg.db_dsn) as conn:
            a, data = attachments.read(conn, _user(conn, request), _uuid(attachment_id, "attachment"))
        inline = a["content_type"] in attachments.INLINE_TYPES
        disp = "inline" if inline else "attachment"
        fname = urllib.parse.quote(a["filename"])
        return Response(data, media_type=a["content_type"], headers={
            "Content-Disposition": f"{disp}; filename=\"attachment\"; filename*=UTF-8''{fname}",
            "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
            "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin"})

    # ------------------------------------------------------------ event stream (ADR-0012 §7)
    @app.get(f"{api}/events")
    async def event_stream(request: Request, cursor: int | None = None, last_event_id: str | None = Header(None)) -> Response:
        def start() -> tuple[JSON_T, int, list[Any]]:
            with tx(cfg.db_dsn) as conn:
                u = _user(conn, request)
                c = cursor if cursor is not None else (int(last_event_id) if last_event_id and last_event_id.isdigit() else None)
                if c is None:
                    c = events.head(conn)  # no cursor: live from now (the snapshot came from /dashboard)
                events.check_cursor(conn, c)
                return u, c, access.visible_projects(conn, u)

        user, cur, granted = await run_in_threadpool(start)

        def poll(c: int) -> tuple[list[JSON_T], list[Any], bool]:
            with tx(cfg.db_dsn) as conn:
                alive = auth.session_user(conn, request.cookies.get(COOKIE)) is not None
                evs, projects = events.read(conn, user, c)
            # a stream that stays open makes no other request: it has to ask the directory itself (review P2-VB #3)
            return evs, projects, alive and _ad_standing(request, user)

        async def gen() -> AsyncIterator[str]:
            c = cur
            yield f"retry: 2000\nevent: hello\ndata: {json.dumps({'cursor': c})}\n\n"
            last_ping = time.monotonic()
            last_check = time.monotonic()
            while not await request.is_disconnected():
                evs, projects, alive = await run_in_threadpool(poll, c)
                lost = [str(p) for p in granted if p not in projects]
                if lost or not alive:  # grants re-checked on every poll (<= 2 s): revoked streams are told and closed
                    yield f"event: revoked\ndata: {json.dumps({'project_ids': lost, 'session': alive})}\n\n"
                    return
                for e in evs:
                    c = e["seq"]
                    yield f"id: {c}\nevent: {e['type']}\ndata: {json.dumps(e)}\n\n"
                if time.monotonic() - last_ping > 2:
                    yield f": ping {c}\n\n"
                    last_ping = time.monotonic()
                if time.monotonic() - last_check > 2:
                    granted[:] = [p for p in granted if p in projects] + [p for p in projects if p not in granted]
                    last_check = time.monotonic()
                await asyncio.sleep(0.5)

        return StreamingResponse(gen(), media_type="text/event-stream", headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})

    # ------------------------------------------------------------ Repo 設定 (ADR-0019)
    @app.get(f"{api}/me")
    def me(request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            roles = [r["role"] for r in conn.execute("select role from engine.user_roles where user_id = %s order by role", [u["id"]]).fetchall()]
            owns = conn.execute("select 1 from engine.project_grants where user_id = %s and role = 'owner' limit 1", [u["id"]]).fetchone()
        return {"username": u["username"], "roles": roles, "owns_projects": owns is not None,
                "id": str(u["id"]), "version": u["version"], "display_name": u["display_name"],
                "auth_source": u["auth_source"], "must_change_password": u["must_change_password"]}

    def _repo_admin(conn: Conn, request: Request) -> JSON_T:
        u = _user(conn, request)
        if not repos.is_repo_admin(conn, u):
            raise ApiError(403, "forbidden", "repo_admin role required")
        return u

    @app.get(f"{api}/repo-settings")
    def repo_settings(request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            _repo_admin(conn, request)
            return repos.settings_view(conn)

    @app.post(f"{api}/repo-connections", status_code=201)
    def create_repo_connection(request: Request, body: Any = Body(...)) -> JSON_T:
        b = _shape(body, {"name": str, "base_url": str, "secret_ref": str}, {"public_url": (str, type(None))})
        if not repos.valid_name(b["name"]):
            raise _bad("name: lowercase letters, digits and '-', at most 40", field="name")
        if not repos.valid_name(b["secret_ref"]):
            raise _bad("secret_ref is a name (a directory under the server's secrets dir), not a path", field="secret_ref")
        base = repos.validate_url(b["base_url"], "base_url", required=True)
        public = repos.validate_url(b.get("public_url"), "public_url", required=False)
        with tx(cfg.db_dsn) as conn:
            u = _repo_admin(conn, request)
            row = conn.execute("""insert into engine.repo_connections (name, base_url, public_url, secret_ref, created_by)
                                  values (%s,%s,%s,%s,%s) on conflict (name) do nothing returning *""",
                               [b["name"], base, public, b["secret_ref"], f"user:{u['username']}"]).fetchone()
            if row is None:
                raise conflict("name_taken", "a connection with this name already exists")
            service.audit(conn, f"user:{u['username']} (role repo_admin)", "repo.connection_create", f"repo_connection:{row['id']}",
                          f"{b['name']} {base} secret_ref={b['secret_ref']}", request.state.cid)
            return repos.connection_json(row, [])

    @app.patch(f"{api}/repo-connections/{{connection_id}}")
    def update_repo_connection(connection_id: str, request: Request, body: Any = Body(...)) -> JSON_T:
        b = _shape(body, {"expected_version": int}, {"base_url": str, "public_url": (str, type(None)), "secret_ref": str})
        if "secret_ref" in b and not repos.valid_name(b["secret_ref"]):
            raise _bad("secret_ref is a name, not a path", field="secret_ref")
        base = repos.validate_url(b["base_url"], "base_url", required=True) if "base_url" in b else None
        public = repos.validate_url(b.get("public_url"), "public_url", required=False)
        with tx(cfg.db_dsn) as conn:
            u = _repo_admin(conn, request)
            cur = conn.execute("select * from engine.repo_connections where id = %s for update", [_uuid(connection_id, "connection")]).fetchone()
            if cur is None:
                raise not_found("connection")
            if cur["version"] != b["expected_version"]:
                raise ApiError(409, "version_conflict", "the connection changed; reload", {"version": cur["version"]})
            row = must(conn.execute("""update engine.repo_connections set base_url = %s, public_url = %s, secret_ref = %s,
                                       version = version + 1, updated_at = now() where id = %s returning *""",
                                    [base or cur["base_url"], public if "public_url" in b else cur["public_url"],
                                     b.get("secret_ref", cur["secret_ref"]), cur["id"]]).fetchone())
            # the connection changed: every target's last check is void until it is checked again (ADR-0019 §2.4)
            conn.execute("update engine.repo_targets set last_check = null, version = version + 1 where connection_id = %s", [cur["id"]])
            service.audit(conn, f"user:{u['username']} (role repo_admin)", "repo.connection_update", f"repo_connection:{cur['id']}",
                          f"{row['base_url']} secret_ref={row['secret_ref']}", request.state.cid)
            tg = conn.execute("select * from engine.repo_targets where connection_id = %s order by created_at", [cur["id"]]).fetchall()
            return repos.connection_json(row, [repos.target_json(x) for x in tg])

    @app.post(f"{api}/repo-connections/{{connection_id}}/targets", status_code=201)
    def create_repo_target(connection_id: str, request: Request, body: Any = Body(...)) -> JSON_T:
        b = _shape(body, {"gitlab_project_id": int, "project_path": str})
        if b["gitlab_project_id"] <= 0:
            raise _bad("gitlab_project_id must be positive", field="gitlab_project_id")
        path = b["project_path"]
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*(/[A-Za-z0-9][A-Za-z0-9_.-]*)+", path) or ".." in path or len(path) > 255:
            raise _bad("project_path must look like group/project", field="project_path")
        with tx(cfg.db_dsn) as conn:
            u = _repo_admin(conn, request)
            c = conn.execute("select id from engine.repo_connections where id = %s", [_uuid(connection_id, "connection")]).fetchone()
            if c is None:
                raise not_found("connection")
            tid = uuid.uuid4()
            row = conn.execute("""insert into engine.repo_targets (id, connection_id, gitlab_project_id, project_path, mirror_key, created_by)
                                  values (%s,%s,%s,%s,%s,%s) on conflict (connection_id, gitlab_project_id) do nothing returning *""",
                               [tid, c["id"], b["gitlab_project_id"], path, f"gl-{tid}", f"user:{u['username']}"]).fetchone()
            if row is None:
                raise conflict("target_exists", "this GitLab project is already a target of the connection")
            service.audit(conn, f"user:{u['username']} (role repo_admin)", "repo.target_create", f"repo_target:{tid}",
                          f"{b['gitlab_project_id']} {path}", request.state.cid)
            return repos.target_json(row, 0)

    @app.post(f"{api}/repo-targets/{{target_id}}/check")
    def check_repo_target(target_id: str, request: Request) -> JSON_T:
        tid = _uuid(target_id, "repo target")
        with tx(cfg.db_dsn) as conn:
            u = _repo_admin(conn, request)
            row = conn.execute(f"{repos.TARGET_SQL} where t.id = %s", [tid]).fetchone()  # noqa: S608 - constant SQL
            if row is None:
                raise not_found("repo target")
        res = repos.run_check(row)   # network: no transaction open
        with tx(cfg.db_dsn) as conn:
            # only if nobody changed the target or its connection meanwhile (a stale result never turns a target green)
            conn.execute("update engine.repo_targets set last_check = %s, updated_at = now() where id = %s and version = %s",
                         [Jsonb(res), tid, row["version"]])
            service.audit(conn, f"user:{u['username']} (role repo_admin)", "repo.check", f"repo_target:{tid}",
                          "ok" if res["ok"] else "fail: " + ",".join(c["name"] for c in res["checks"] if c["status"] == "fail"), request.state.cid)
        return res

    @app.get(f"{api}/repo-targets")
    def list_repo_targets(request: Request) -> JSON_T:
        """Choices for a project owner's binding: only to users who own a project or administer repos."""
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            owns = conn.execute("select 1 from engine.project_grants where user_id = %s and role = 'owner' limit 1", [u["id"]]).fetchone()
            if owns is None and not repos.is_repo_admin(conn, u):
                raise ApiError(403, "forbidden", "project owner or repo_admin role required")
            rows = conn.execute(f"{repos.TARGET_SQL} order by c.name, t.project_path").fetchall()  # noqa: S608 - constant SQL
        return {"items": [{"id": str(r["id"]), "connection_name": r["connection_name"], "project_path": r["project_path"],
                           "gitlab_project_id": r["gitlab_project_id"], "check_ok": repos.check_ok(r),
                           "checked_at": (r.get("last_check") or {}).get("checked_at")} for r in rows]}

    def _repository_view(conn: Conn, u: JSON_T, project_id: str) -> JSON_T:
        role = _grant(conn, u, project_id, "viewer")
        p = must(conn.execute("select repo_binding, repo_target_id from engine.projects where id = %s", [project_id]).fetchone())
        busy = conn.execute("select 1 from engine.attempts x join engine.tasks t on t.id = x.task_id where t.project_id = %s limit 1",
                            [project_id]).fetchone() is not None
        tg = repos.target_of_project(conn, project_id) if p["repo_binding"] == "gitlab" else None
        return {"project_id": project_id, "repo_binding": p["repo_binding"], "locked": busy, "can_change": role == "owner" and not busy,
                "target": ({"id": str(tg["id"]), "connection_name": tg["connection_name"], "project_path": tg["project_path"],
                            "gitlab_project_id": tg["gitlab_project_id"], "check_ok": repos.check_ok(tg),
                            "web_url": f"{str(tg['public_url']).rstrip('/')}/{tg['project_path']}" if tg.get("public_url") else None}
                           if tg else None)}

    @app.get(f"{api}/projects/{{project_id}}/repository")
    def project_repository(project_id: str, request: Request) -> JSON_T:
        pid = _uuid(project_id, "project")
        with tx(cfg.db_dsn) as conn:
            return _repository_view(conn, _user(conn, request), pid)

    @app.put(f"{api}/projects/{{project_id}}/repository")
    def bind_project_repository(project_id: str, request: Request, body: Any = Body(...)) -> JSON_T:
        b = _shape(body, {"kind": (str, type(None))}, {"target_id": (str, type(None))})
        pid = _uuid(project_id, "project")
        target = _valid_uuid(b["target_id"], "target_id") if b.get("target_id") else None
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            _grant(conn, u, pid, "owner")
            repos.bind(conn, pid, b["kind"], target, f"user:{u['username']} (role owner)", request.state.cid, require_check=True)
            return _repository_view(conn, u, pid)

    # ------------------------------------------------------------ Planka webhook / sync
    @app.post(f"{api}/integrations/gitlab/webhook", status_code=202)
    async def gitlab_webhook(request: Request, x_gitlab_token: str | None = Header(None),
                             x_gitlab_event_uuid: str | None = Header(None)) -> JSON_T:
        """ADR-0018 §4 (G4-009): secret token compared in constant time; duplicates by event UUID; pipeline status monotonic."""
        def who() -> dict[str, Any] | None:   # ADR-0019 §2.5: the token selects its connection (constant-time, every one)
            with tx(cfg.db_dsn) as conn:
                conns = conn.execute("select id, secret_ref from engine.repo_connections").fetchall()
            return repos.match_webhook(conns, x_gitlab_token or "", repos.secrets_dir())

        source = await run_in_threadpool(who)
        if source is None:
            raise ApiError(401, "unauthenticated", "invalid webhook credentials")
        raw = await request.body()
        if len(raw) > 2_000_000:
            raise _bad("payload too large")
        try:
            body = json.loads(raw)
        except ValueError:
            raise _bad("payload is not JSON") from None
        if not isinstance(body, dict):
            raise _bad("payload must be an object")

        def store() -> JSON_T:
            with tx(cfg.db_dsn) as conn:
                return gitlab_flow.webhook(conn, x_gitlab_event_uuid, body, source["id"])

        return await run_in_threadpool(store)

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

    # ------------------------------------------------------------ Test & Evidence Center (S5, ADR-0016)
    @app.get(f"{api}/test-cases")
    def list_cases(request: Request) -> JSON_T:
        """OpenAPI listTestCases: the executable registry (test-registry.schema.json), as imported from Git."""
        with tx(cfg.db_dsn) as conn:
            _user(conn, request)
            return testcenter.registry(conn)

    @app.get(f"{api}/test-catalog")
    def test_catalog(request: Request, stage: str | None = None, requirement: str | None = None, status: str | None = None,
                     commit: str | None = None) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            return testcenter.cases(conn, _user(conn, request), {"stage": stage, "requirement": requirement, "status": status, "commit": commit})

    @app.get(f"{api}/test-catalog/{{case_id}}")
    def test_case_history(case_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            return testcenter.case_history(conn, _user(conn, request), case_id)

    @app.post(f"{api}/test-runs", status_code=202)
    def create_test_run(request: Request, body: Any = Body(...), idempotency_key: str | None = Header(None)) -> JSON_T:
        key = _key(idempotency_key)
        if not isinstance(body, dict):
            raise _bad("body must be an object")
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            digest, prev = service.idempotent(conn, f"test-runs:{u['id']}", key, body)
            if prev:
                return dict(prev[1])
            out = testcenter.request_rerun(conn, u, body)
            service.remember(conn, f"test-runs:{u['id']}", key, digest, 202, out)
            return out

    @app.get(f"{api}/test-runs/{{run_id}}/evidence-items")
    def evidence_items(run_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            return testcenter.evidence_items(conn, _run_for(conn, _user(conn, request), run_id))

    @app.get(f"{api}/evidence/{{evidence_id}}/content")
    def evidence_content(evidence_id: str, request: Request) -> Response:
        eid = _uuid(evidence_id, "evidence")
        refusal: ApiError | None = None
        rng: tuple[int, int] | None = None
        size = -1
        with tx(cfg.db_dsn) as conn:  # every outcome is audited and COMMITTED; a refusal is raised only after the commit
            u = _user(conn, request)
            e = testcenter.evidence_for(conn, u, eid)
            actor = f"user:{u['username']}"
            path = evstore.path_for(os.environ.get("CC_EVIDENCE_STORE", "/evidence"), e["sha256"]) if e else None
            if not e or path is None:  # same answer whether it exists elsewhere or not; the attempt is still recorded
                result, refusal = "denied: no grant or not found", not_found("evidence")
            elif e["state"] != "stored":
                result, refusal = "expired", ApiError(410, "expired", "this evidence passed its retention period and was removed")
            else:
                size = path.stat().st_size if path.is_file() else -1
                if size != e["bytes"] or not evstore.verify(path, e["sha256"]):  # OpenAPI: hash verified on every read
                    result, refusal = "integrity: size mismatch or missing", ApiError(409, "evidence_integrity", "stored evidence does not match its record")
                else:
                    try:
                        rng = evstore.parse_range(request.headers.get("range"), size)
                        result = f"served {'range' if rng else 'full'}"
                    except evstore.RangeNotSatisfiable:
                        result = "denied: range not satisfiable"
            service.audit(conn, actor, "evidence.read", f"evidence:{eid}", result, None)
        if refusal is not None:
            raise refusal
        if result == "denied: range not satisfiable":
            return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
        assert e is not None and path is not None  # noqa: S101 - narrowed above: served only when both exist
        headers = {**evstore.content_headers(e["type"], Path(e["relpath"]).name), "Accept-Ranges": "bytes"}
        start, end = rng if rng else (0, size - 1)
        if rng:
            headers["Content-Range"] = f"bytes {start}-{end}/{size}"
        headers["Content-Length"] = str(end - start + 1)

        def chunks() -> Any:
            with path.open("rb") as f:
                f.seek(start)
                left = end - start + 1
                while left > 0:
                    b = f.read(min(1 << 20, left))
                    if not b:
                        return
                    left -= len(b)
                    yield b
        return StreamingResponse(chunks(), status_code=206 if rng else 200, headers=headers, media_type=headers["Content-Type"])

    @app.get(f"{api}/test-runs")
    def list_runs(request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            u = _user(conn, request)
            rows = conn.execute("""select distinct r.* from engine.test_runs r join engine.test_run_links l on l.run_id = r.run_id
                                   join engine.project_grants g on g.project_id = l.project_id and g.user_id = %s
                                   order by r.imported_at desc limit 200""", [u["id"]]).fetchall()
            pending = testcenter.pending_reruns(conn, u)  # requested runs not produced yet: NOT_RUN (ADR-0016 §5)
        return {"items": [*pending, *[run_json(r) for r in rows]]}

    @app.get(f"{api}/test-runs/{{run_id}}")
    def get_run(run_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            return run_json(_run_for(conn, _user(conn, request), run_id))

    @app.get(f"{api}/test-runs/{{run_id}}/evidence")
    def run_evidence(run_id: str, request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            return dict(_run_for(conn, _user(conn, request), run_id)["manifest"])

    pm.register(app, cfg, api)  # ADR-0028: the PM work orders' routes, one module each
    p2.register(app, cfg, api)  # ADR-0022..0026: phase 2 routes, one module per work package

    # ------------------------------------------------------------ web (same origin)
    if (WEB_DIR / "index.html").exists():
        if (WEB_DIR / "assets").is_dir():
            app.mount("/assets", StaticFiles(directory=WEB_DIR / "assets"), name="assets")

        @app.get("/{path:path}", include_in_schema=False)
        def spa(path: str) -> Response:
            if path.startswith("api/"):
                raise not_found()
            return FileResponse(WEB_DIR / "index.html", headers={"Cache-Control": "no-store", "Content-Security-Policy": SPA_CSP})

    return app


def app_factory() -> FastAPI:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    return create_app()
