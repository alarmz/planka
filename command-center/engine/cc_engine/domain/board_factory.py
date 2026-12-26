"""Create a Planka board from the six-column template and bind it as a project (ADR-0022 §2.2, ADR-0024 step 3).
Interface fixed by docs/dev/P2-CONTRACT.md §3; body by package E3."""
from __future__ import annotations

from typing import Any

from psycopg.types.json import Jsonb

from cc_engine.adapters.planka.client import Planka, PlankaError
from cc_engine.config import Settings
from cc_engine.db.conn import Conn, must
from cc_engine.domain import service, users
from cc_engine.domain.errors import ApiError

COLUMNS = {"backlog": "Backlog", "ready": "Ready", "running": "Running", "waiting": "等待處理", "review": "Review", "done": "Done"}


def create_project(conn: Conn, cfg: Settings, *, name: str, key: str, owner_id: Any, operator_id: Any, actor: str, cid: str) -> Any:
    """Create board + project and return the project id. `key` makes it idempotent: the same key returns the same project
    and creates nothing. Grants owner/operator and applies the default grants (users.apply_default_grants)."""
    conn.execute("select pg_advisory_xact_lock(hashtextextended(%s, 0))", [key])
    existing = conn.execute("select id from engine.projects where creation_key=%s", [key]).fetchone()
    if existing:
        return existing["id"]
    pk = Planka(cfg.planka_url, api_key=cfg.planka_api_key)
    try:
        project = pk.req("POST", "/api/projects", {"type": "private", "name": name})["item"]["id"]
        board = pk.req("POST", f"/api/projects/{project}/boards", {"name": name, "position": 65536})["item"]["id"]
        mapping = {k: pk.create_list(board, label, i * 65536)["id"] for i, (k, label) in enumerate(COLUMNS.items(), 1)}
    except (PlankaError, OSError):
        raise ApiError(502, "board_creation_failed", "Planka could not create the private board") from None
    pid = must(conn.execute("insert into engine.projects(name,planka_project_id,creation_key) values (%s,%s,%s) returning id",
                            [name, project, key]).fetchone())["id"]
    conn.execute("insert into engine.board_bindings(project_id,board_id,list_mapping) values (%s,%s,%s)", [pid, board, Jsonb(mapping)])
    conn.execute("insert into engine.project_grants(project_id,user_id,role) values (%s,%s,'owner')", [pid, owner_id])
    if operator_id and str(owner_id) != str(operator_id):
        conn.execute("insert into engine.project_grants(project_id,user_id,role) values (%s,%s,'operator')", [pid, operator_id])
    users.apply_default_grants(conn, pid)
    service.audit(conn, actor, "board.bind", f"project:{pid}", "ok", cid)
    return pid
