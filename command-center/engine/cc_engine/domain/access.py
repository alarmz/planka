"""Per-object access checks (SPEC §3, ADR-0012 §1). Roles stack owner ⊇ operator ⊇ viewer. An object of a project the
user holds no grant for does not exist for them (404); a visible object they may not change is 403."""
from __future__ import annotations

from typing import Any

from cc_engine.db.conn import Conn
from cc_engine.domain.errors import ApiError, not_found

RANK = {"viewer": 0, "operator": 1, "owner": 2}


def role_in(conn: Conn, user: dict[str, Any], project_id: Any) -> str | None:
    g = conn.execute("select role from engine.project_grants where user_id = %s and project_id = %s", [user["id"], project_id]).fetchone()
    return None if g is None else str(g["role"])


def require(conn: Conn, user: dict[str, Any], project_id: Any, need: str = "viewer", what: str = "project") -> str:
    role = role_in(conn, user, project_id)
    if role is None:
        raise not_found(what)
    if RANK[role] < RANK[need]:
        raise ApiError(403, "forbidden", f"{need} role required")
    return role


def visible_projects(conn: Conn, user: dict[str, Any]) -> list[Any]:
    return [r["project_id"] for r in conn.execute("select project_id from engine.project_grants where user_id = %s", [user["id"]]).fetchall()]
