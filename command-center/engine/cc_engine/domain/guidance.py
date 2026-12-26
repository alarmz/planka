"""Append-only project guidance (ADR-0028 §10)."""
from typing import Any

from cc_engine.db.conn import Conn
from cc_engine.domain import service
from cc_engine.domain.errors import ApiError, conflict

type Row = dict[str, Any]


def next_revision(content: str, base: int, latest: int) -> int:
    if len(content) > 4000 or "\x00" in content:
        raise ApiError(400, "validation_failed", "guidance must be text of at most 4000 characters without NUL")
    if base != latest:
        raise conflict("version_conflict", "guidance has changed", revision=latest)
    return latest + 1


def current(conn: Conn, project_id: Any) -> Row | None:
    return conn.execute("""select content, revision from engine.project_guidance
                           where project_id = %s order by revision desc limit 1""", [project_id]).fetchone()


def snapshot_revision(latest: Row | None) -> int | None:
    """A blank revision clears guidance while remaining in the edit history."""
    return int(latest["revision"]) if latest and latest["content"].strip() else None


def at(conn: Conn, project_id: Any, revision: int) -> Row | None:
    return conn.execute("""select content, revision from engine.project_guidance
                           where project_id = %s and revision = %s""", [project_id, revision]).fetchone()


def overview(conn: Conn, project_id: str, can_edit: bool) -> Row:
    rows = conn.execute("""select g.revision, u.username updated_by, g.created_at updated_at,
                                  case when g.revision = max(g.revision) over () then g.content end as content
                           from engine.project_guidance g join engine.users u on u.id = g.created_by
                           where g.project_id = %s order by g.revision desc""", [project_id]).fetchall()
    content = rows[0]["content"] if rows else ""
    for row in rows:
        del row["content"]
        row["updated_at"] = service.iso(row["updated_at"])
    latest = rows[0] if rows else {"revision": 0, "updated_by": None, "updated_at": None}
    return {**latest, "content": content, "history": rows, "can_edit": can_edit}


def save(conn: Conn, project_id: str, user_id: Any, content: str, base: int) -> int:
    # Serialize writers even when there is no guidance row yet.
    conn.execute("select id from engine.projects where id = %s for no key update", [project_id])
    latest = current(conn, project_id)
    revision = next_revision(content, base, latest["revision"] if latest else 0)
    conn.execute("""insert into engine.project_guidance (project_id, revision, content, created_by)
                    values (%s, %s, %s, %s)""", [project_id, revision, content, user_id])
    return revision
