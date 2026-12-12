"""Global event stream (SPEC §4 `/events`, ADR-0012 §7).

Writers only insert outbox rows. One sequencer (advisory lock) stamps committed rows with a gap-free, monotonically
increasing `stream_seq` in its own transaction, so a reader that has seen seq N has seen every committed event <= N
(no "later id commits first" holes). Readers deliver `stream_seq > cursor` for the projects the user can see now.
"""
from __future__ import annotations

from typing import Any

from cc_engine.db.conn import Conn, must
from cc_engine.domain import access, service
from cc_engine.domain.errors import ApiError

SEQUENCER_LOCK = 0x43430007


def sequence(conn: Conn, limit: int = 500) -> int:
    got = must(conn.execute("select pg_try_advisory_xact_lock(%s) ok", [SEQUENCER_LOCK]).fetchone())["ok"]
    if not got:
        return 0
    return conn.execute("""update engine.outbox o set stream_seq = s.seq from (
                             select event_id, nextval('engine.stream_seq') seq from (
                               select event_id from engine.outbox where stream_seq is null order by created_at, event_id limit %s) x) s
                           where o.event_id = s.event_id""", [limit]).rowcount


def head(conn: Conn) -> int:
    return int(must(conn.execute("select coalesce(max(stream_seq), 0) m from engine.outbox").fetchone())["m"])


def horizon(conn: Conn) -> int:
    return int(must(conn.execute("select min_seq from engine.event_horizon where id = 1").fetchone())["min_seq"])


def check_cursor(conn: Conn, cursor: int) -> None:
    if cursor < horizon(conn):
        raise ApiError(410, "cursor_expired", "the cursor is older than the retained events; reload the snapshot")


def event_json(r: dict[str, Any]) -> dict[str, Any]:
    return {"event_id": str(r["event_id"]), "seq": int(r["stream_seq"]), "type": r["type"],
            "project_id": str(r["project_id"]) if r["project_id"] else None, "aggregate_id": str(r["aggregate_id"]),
            "aggregate_version": int(r["aggregate_version"]), "schema_version": int(r["schema_version"]),
            "occurred_at": service.iso(r["created_at"]), "payload": r["payload"]}


def read(conn: Conn, user: dict[str, Any], cursor: int, limit: int = 200) -> tuple[list[dict[str, Any]], list[Any]]:
    """Events after `cursor` in the user's CURRENT projects (grant re-read on every call)."""
    projects = access.visible_projects(conn, user)
    rows = conn.execute("""select * from engine.outbox where stream_seq > %s and project_id = any(%s)
                           order by stream_seq limit %s""", [cursor, projects, limit]).fetchall()
    return [event_json(r) for r in rows], projects
