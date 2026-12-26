"""Phase 2 routes: the import wizard (ADR-0024, F5). Rules live in cc_engine.domain.imports; every step answers with the
import as the caller may see it now (each step done / todo / blocked with its reason), so a page that is reloaded mid-way
resumes from it.

Network work (step 2 reads GitLab, step 3 with an existing board reads Planka) runs with no transaction open: the caller is
checked first, the network call runs, then a second transaction re-checks and writes."""
from __future__ import annotations

import re
import urllib.error
from typing import Any

from fastapi import Body, FastAPI, Header, Request

from cc_engine.adapters.planka.client import Planka, PlankaError
from cc_engine.config import Settings
from cc_engine.db.conn import tx
from cc_engine.domain import imports, service
from cc_engine.domain.errors import ApiError

JSON_T = dict[str, Any]


def planka_for(cfg: Settings) -> Planka:
    """The Engine's Planka service user (replaceable in tests)."""
    return Planka(cfg.planka_url, api_key=cfg.planka_api_key)


def fetch_board(cfg: Settings, board_id: str) -> JSON_T:
    """An existing board as the service user sees it. A board it cannot see or that does not exist gets the same answer as
    one the caller may not bind (imports.board_unavailable)."""
    if not cfg.planka_url:
        raise ApiError(503, "internal", "Planka is not configured")
    try:
        return dict(planka_for(cfg).board(board_id))
    except PlankaError as e:
        if e.status in (400, 401, 403, 404):
            raise imports.board_unavailable(board_id) from None
        raise ApiError(502, "internal", "Planka 回應錯誤，請稍後再試") from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise ApiError(502, "internal", "Planka 暫時無法連線，請稍後再試") from None


def _limit(v: str | None) -> int:
    if v is None:
        return imports.LIST_PAGE
    if not re.fullmatch(r"\d{1,3}", v) or not 1 <= int(v) <= 100:
        raise ApiError(400, "validation_failed", "limit must be 1-100", {"field": "limit"})
    return int(v)


def register(app: FastAPI, cfg: Settings, api: str) -> None:
    from cc_engine.api import app as base

    root = f"{api}/imports"

    def view(conn: Any, user: JSON_T, iid: str) -> JSON_T:
        return imports.view(conn, user, imports.visible(conn, user, iid))

    @app.get(root)
    def list_imports(request: Request, cursor: str | None = None, limit: str | None = None) -> JSON_T:
        n = _limit(limit)
        with tx(cfg.db_dsn) as conn:
            return imports.list_for(conn, base._user(conn, request), cursor, n)

    @app.get(root + "/targets")   # before /imports/{import_id}
    def import_targets(request: Request) -> JSON_T:
        with tx(cfg.db_dsn) as conn:
            return {"items": imports.targets_for(conn, base._user(conn, request))}

    @app.post(root, status_code=201)
    def start_import(request: Request, body: Any = Body(...), idempotency_key: str | None = Header(None)) -> JSON_T:
        key = base._key(idempotency_key)
        b = base._shape(body, {"repo_target_id": str})
        target = base._valid_uuid(b["repo_target_id"], "repo_target_id")
        with tx(cfg.db_dsn) as conn:
            u = base._user(conn, request)
            if not imports.can_start(conn, u):
                raise ApiError(403, "forbidden", "project_creator or repo_admin role required")
            conn.execute("select id from engine.users where id = %s for update", [u["id"]])   # serializes this person's starts
            digest, prev = service.idempotent(conn, f"import-start:{u['id']}", key, b)
            if prev:
                return prev[1]
            row = imports.start(conn, u, target, request.state.cid)
            resp = imports.view(conn, u, row)
            service.remember(conn, f"import-start:{u['id']}", key, digest, 201, resp)
            return resp

    @app.get(root + "/{import_id}")
    def get_import(import_id: str, request: Request) -> JSON_T:
        iid = base._uuid(import_id, "import")
        with tx(cfg.db_dsn) as conn:
            return view(conn, base._user(conn, request), iid)

    @app.post(root + "/{import_id}/assess")
    def assess_import(import_id: str, request: Request) -> JSON_T:
        iid = base._uuid(import_id, "import")
        with tx(cfg.db_dsn) as conn:
            target, ticket = imports.begin_assessment(conn, base._user(conn, request), iid)
        result = imports.assess_target(target)   # network: no transaction open
        with tx(cfg.db_dsn) as conn:
            u = base._user(conn, request)
            imports.save_assessment(conn, u, iid, result, ticket, request.state.cid)
            return view(conn, u, iid)

    @app.put(root + "/{import_id}/board")
    def board_step(import_id: str, request: Request, body: Any = Body(...)) -> JSON_T:
        iid = base._uuid(import_id, "import")
        if not isinstance(body, dict) or body.get("mode") not in ("create", "existing"):
            raise base._bad("mode must be create or existing", field="mode")
        if body["mode"] == "create":
            b = base._shape(body, {"mode": str, "name": str})
            with tx(cfg.db_dsn) as conn:
                u = base._user(conn, request)
                imports.create_board(conn, cfg, u, iid, b["name"], request.state.cid)
                return view(conn, u, iid)
        b = base._shape(body, {"mode": str, "board_id": str, "list_mapping": dict})
        if not re.fullmatch(r"\d{1,30}", b["board_id"]):
            raise base._bad("board_id must be a Planka board id", field="board_id")
        imports.check_mapping_shape(b["list_mapping"])   # a malformed mapping is 400 before any board is looked at
        with tx(cfg.db_dsn) as conn:
            u = base._user(conn, request)
            imports.own(conn, u, iid)   # only the starter may bind
            planka_user = imports.planka_identity(conn, u)
        if planka_user is None:
            raise imports.board_unavailable(b["board_id"])
        board = fetch_board(cfg, b["board_id"])   # network: no transaction open
        imports.require_board_editor(board, planka_user, b["board_id"])
        with tx(cfg.db_dsn) as conn:
            u = base._user(conn, request)
            imports.bind_existing_board(conn, u, iid, board, b["board_id"], b["list_mapping"], request.state.cid)
            return view(conn, u, iid)

    @app.put(root + "/{import_id}/repository")
    def repository_step(import_id: str, request: Request) -> JSON_T:
        iid = base._uuid(import_id, "import")
        with tx(cfg.db_dsn) as conn:
            u = base._user(conn, request)
            imports.bind_repository(conn, u, iid, request.state.cid)
            return view(conn, u, iid)

    @app.put(root + "/{import_id}/grants")
    def grants_step(import_id: str, request: Request, body: Any = Body(...)) -> JSON_T:
        iid = base._uuid(import_id, "import")
        b = base._shape(body, {"grants": list})
        with tx(cfg.db_dsn) as conn:
            u = base._user(conn, request)
            imports.set_grants(conn, u, iid, b["grants"], request.state.cid)
            return view(conn, u, iid)

    @app.put(root + "/{import_id}/agents")
    def agents_step(import_id: str, request: Request, body: Any = Body(...)) -> JSON_T:
        iid = base._uuid(import_id, "import")
        b = base._shape(body, {"agent_ids": list})
        with tx(cfg.db_dsn) as conn:
            u = base._user(conn, request)
            imports.set_agents(conn, u, iid, b["agent_ids"], request.state.cid)
            return view(conn, u, iid)

    @app.put(root + "/{import_id}/spec")
    def spec_step(import_id: str, request: Request, body: Any = Body(...)) -> JSON_T:
        iid = base._uuid(import_id, "import")
        b = base._shape(body, {"mode": str}, {"note": (str, type(None))})
        with tx(cfg.db_dsn) as conn:
            u = base._user(conn, request)
            imports.first_spec(conn, u, iid, b["mode"], b.get("note"), request.state.cid)
            return view(conn, u, iid)
