"""Accounts, global roles and default grants (ADR-0026). Interface fixed by docs/dev/P2-CONTRACT.md §3; body by package E7."""
from __future__ import annotations

from typing import Any

from cc_engine.db.conn import Conn

GLOBAL_ROLES = ("fleet_admin", "repo_admin", "user_admin", "project_creator")


def has_role(conn: Conn, user: dict[str, Any], role: str) -> bool:
    """True when the user holds this global role."""
    return conn.execute("select 1 from engine.user_roles where user_id = %s and role = %s", [user["id"], role]).fetchone() is not None


def apply_default_grants(conn: Conn, project_id: Any) -> int:
    """Give a newly created project the grants of every default-grant rule; returns how many grants were added. Idempotent."""
    raise NotImplementedError("package E7")


def revoke_sessions(conn: Conn, user_id: Any) -> None:
    """End every session of this user at once."""
    conn.execute("delete from engine.sessions where user_id = %s", [user_id])
