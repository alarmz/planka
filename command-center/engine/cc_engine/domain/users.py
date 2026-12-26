"""Accounts, global roles and default grants (ADR-0026). Interface fixed by docs/dev/P2-CONTRACT.md §3; body by package E7."""

from __future__ import annotations

import json
import secrets
from typing import Any

from cc_engine import auth
from cc_engine.db.conn import Conn
from cc_engine.domain import access, service
from cc_engine.domain.errors import ApiError, conflict, not_found

GLOBAL_ROLES = ("fleet_admin", "repo_admin", "user_admin", "project_creator")


def has_role(conn: Conn, user: dict[str, Any], role: str) -> bool:
    """True when the user holds this global role."""
    return conn.execute("select 1 from engine.user_roles where user_id = %s and role = %s", [user["id"], role]).fetchone() is not None


def apply_default_grants(conn: Conn, project_id: Any) -> int:
    """Give a newly created project the grants of every default-grant rule; returns how many grants were added. Idempotent."""
    # A null project selects all projects for the explicitly confirmed backfill.
    return conn.execute("""
        insert into engine.project_grants(user_id,project_id,role)
        select d.user_id,p.id,d.role from engine.default_grants d cross join engine.projects p
        where %s::uuid is null or p.id=%s order by d.user_id,p.id
        on conflict(user_id,project_id) do nothing""", [project_id, project_id]).rowcount


def revoke_sessions(conn: Conn, user_id: Any) -> None:
    """End every session of this user at once."""
    conn.execute("delete from engine.sessions where user_id = %s", [user_id])


def lock_user(conn: Conn, uid: Any, expected: int) -> dict[str, Any]:
    row = conn.execute(
        """select id,version,disabled,auth_source,must_change_password
                          from engine.users where id=%s for update""",
        [uid],
    ).fetchone()
    if not row:
        raise not_found("user")
    if row["version"] != expected:
        raise conflict("version_conflict", "user changed; refresh and retry")
    return row


def record(conn: Conn, actor: str, action: str, obj: str, before: Any, after: Any, cid: str | None) -> None:
    service.audit(conn, actor, action, obj, json.dumps({"before": before, "after": after}), cid)


def validate_password(password: str) -> None:
    if not 12 <= len(password) <= 256 or "\x00" in password:
        raise ApiError(400, "validation_failed", "password must have 12 to 256 characters")


def reset_password(conn: Conn, target: dict[str, Any], actor: str, cid: str) -> dict[str, Any]:
    if target["auth_source"] != "local":
        raise conflict("external_account", "AD passwords cannot be reset here")
    temporary = secrets.token_urlsafe(24)
    uid = target["id"]
    conn.execute("update engine.users set password_hash=%s,must_change_password=true,version=version+1 where id=%s", [auth.hash_password(temporary), uid])
    revoke_sessions(conn, uid)
    record(conn, actor, "user.reset_password", f"user:{uid}", target["must_change_password"], True, cid)
    return {"version": target["version"] + 1, "temporary_password": temporary}


def protect_admin(conn: Conn, uid: Any) -> None:
    # Serialize concurrent removals of different administrators.
    conn.execute("lock table engine.user_roles in share row exclusive mode")
    if (
        has_role(conn, {"id": uid}, "user_admin")
        and not conn.execute(
            """
        select 1 from engine.user_roles r join engine.users u on u.id=r.user_id
        where r.role='user_admin' and not u.disabled and u.id<>%s limit 1""",
            [uid],
        ).fetchone()
    ):
        raise conflict("last_user_admin", "cannot remove the last active user administrator")


def change_role(conn: Conn, uid: Any, role: str, add: bool, actor: str, cid: str | None) -> bool:
    if role not in GLOBAL_ROLES:
        raise ApiError(400, "validation_failed", "invalid global role")
    if not add and role == "user_admin":
        protect_admin(conn, uid)
    before = has_role(conn, {"id": uid}, role)
    if add:
        conn.execute("insert into engine.user_roles(user_id,role) values(%s,%s) on conflict do nothing", [uid, role])
    elif before:
        conn.execute("delete from engine.user_roles where user_id=%s and role=%s", [uid, role])
        revoke_sessions(conn, uid)
    conn.execute("update engine.users set version=version+1 where id=%s", [uid])
    record(conn, actor, "role.grant" if add else "role.revoke", f"user:{uid}", {role: before}, {role: add}, cid)
    return before != add


def change_member(conn: Conn, uid: Any, pid: Any, role: str | None, actor: str, cid: str | None) -> bool:
    """Caller holds both the target account and project row locks."""
    if role is not None and role not in access.RANK:
        raise ApiError(400, "validation_failed", "invalid project role")
    before = access.role_in(conn, {"id": uid}, pid)
    if (
        before == "owner"
        and role != "owner"
        and not conn.execute(
            """
            select 1 from engine.project_grants g join engine.users u on u.id=g.user_id
            where g.project_id=%s and g.role='owner' and g.user_id<>%s and not u.disabled""",
            [pid, uid],
        ).fetchone()
    ):
        raise conflict("last_owner", "cannot remove the last project owner")
    if role:
        conn.execute(
            """insert into engine.project_grants(user_id,project_id,role) values(%s,%s,%s)
                        on conflict(user_id,project_id) do update set role=excluded.role""",
            [uid, pid, role],
        )
    else:
        conn.execute("delete from engine.project_grants where user_id=%s and project_id=%s", [uid, pid])
    if before and (not role or access.RANK[role] < access.RANK[before]):
        revoke_sessions(conn, uid)
    conn.execute("update engine.users set version=version+1 where id=%s", [uid])
    record(conn, actor, "project.grant" if role else "project.revoke", f"project:{pid}:user:{uid}", before, role, cid)
    return before != role
