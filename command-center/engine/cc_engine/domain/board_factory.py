"""Create a Planka board from the six-column template and bind it as a project (ADR-0022 §2.2, ADR-0024 step 3).
Interface fixed by docs/dev/P2-CONTRACT.md §3; body by package E3."""
from __future__ import annotations

from http.client import HTTPException
from json import JSONDecodeError
from typing import Any

from psycopg.types.json import Jsonb

from cc_engine.adapters.planka.client import Planka, PlankaError
from cc_engine.config import Settings
from cc_engine.db.conn import Conn, must, tx
from cc_engine.domain import service, users
from cc_engine.domain.errors import ApiError

COLUMNS = {"backlog": "Backlog", "ready": "Ready", "running": "Running", "waiting": "等待處理", "review": "Review", "done": "Done"}


def _provision(pk: Planka, dsn: str, key: str, name: str) -> tuple[str, str]:
    # The caller serializes by key. Commit each checkpoint independently so a
    # later rollback (including a failed Engine binding) cannot erase progress.
    with tx(dsn) as journal:
        journal.execute("insert into engine.board_creation(creation_key) values (%s) on conflict do nothing", [key])
        row = must(journal.execute("select * from engine.board_creation where creation_key=%s", [key]).fetchone())
    project, board = row["planka_project_id"], row["board_id"]
    marker = f"cc-{row['marker']}"
    if not project:
        # A POST can succeed without its response reaching us. Never adopt a
        # user's unrelated project just because it has the same display name.
        project = next((p["id"] for p in pk.req("GET", "/api/projects")["items"] if p["name"] == marker), None)
        if not project:
            project = pk.req("POST", "/api/projects", {"type": "private", "name": marker})["item"]["id"]
        with tx(dsn) as journal:
            journal.execute("update engine.board_creation set planka_project_id=%s where creation_key=%s", [project, key])
    path = f"/api/projects/{project}"
    detail = pk.req("GET", path)
    if detail["item"]["name"] != name:
        pk.req("PATCH", path, {"name": name})
    if not board:
        board = next((b["id"] for b in detail["included"]["boards"] if b["name"] == marker), None)
        if not board:
            board = pk.req("POST", f"{path}/boards", {"name": marker, "position": 65536})["item"]["id"]
        with tx(dsn) as journal:
            journal.execute("update engine.board_creation set board_id=%s where creation_key=%s", [board, key])
    return project, board


def _configure(pk: Planka, board: str, name: str, people: set[str]) -> dict[str, str]:
    detail = pk.board(board)
    if detail["item"]["name"] != name:
        pk.req("PATCH", f"/api/boards/{board}", {"name": name})
    included = detail["included"]
    members = {m["userId"]: m for m in included["boardMemberships"]}
    service_id = pk.me()["id"]
    for uid in [service_id, *sorted(people - {service_id})]:
        member = members.get(uid)
        if not member:
            pk.req("POST", f"/api/boards/{board}/board-memberships", {"userId": uid, "role": "editor"})
        elif uid == service_id and member["role"] != "editor":
            pk.req("PATCH", f"/api/board-memberships/{member['id']}", {"role": "editor"})
    lists = {item["name"]: item["id"] for item in included["lists"]}
    return {k: lists.get(label) or pk.create_list(board, label, i * 65536)["id"] for i, (k, label) in enumerate(COLUMNS.items(), 1)}


def create_project(conn: Conn, cfg: Settings, *, name: str, key: str, owner_id: Any, operator_id: Any, actor: str, cid: str) -> Any:
    """Create board + project and return the project id. `key` makes it idempotent: the same key returns the same project
    and creates nothing. Grants owner/operator and applies the default grants (users.apply_default_grants)."""
    conn.execute("select pg_advisory_xact_lock(hashtextextended(%s, 0))", [key])
    existing = conn.execute("select id from engine.projects where creation_key=%s", [key]).fetchone()
    if existing:
        return existing["id"]
    pk = Planka(cfg.planka_url, api_key=cfg.planka_api_key)
    try:
        project, board = _provision(pk, cfg.db_dsn, key, name)
        linked = conn.execute("select planka_user_id from engine.users where id in (%s,%s) and planka_user_id is not null", [owner_id, operator_id])
        mapping = _configure(pk, board, name, {r["planka_user_id"] for r in linked})
    except (PlankaError, OSError, HTTPException, JSONDecodeError):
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
