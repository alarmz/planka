"""Atomic claim (SPEC §5): pick (agent, READY task) with SELECT ... FOR UPDATE SKIP LOCKED in one short transaction,
create attempt + lease + outbox, move the task READY -> LEASED. Never calls the network inside the transaction.

Mutual exclusion does not rely on the scheduler being single-instance: any number of scheduler processes (and the
runner-claim path) may run this concurrently; the row locks plus the partial unique indexes
attempts_one_active_per_task / leases_one_active_per_agent are the guarantee.
"""
from __future__ import annotations

import hashlib
import secrets
from typing import Any

from cc_engine.db.conn import Conn, must
from cc_engine.domain import service

AGENT_FRESH_S = 30
ACK_TIMEOUT_S = 30


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _eligible_agents(conn: Conn, agent_id: Any | None, fresh_s: int) -> list[dict[str, Any]]:
    return conn.execute(
        """select a.* from engine.agents a
           where a.state in ('idle', 'online') and a.heartbeat_at > now() - make_interval(secs => %s)
             and (%s::uuid is null or a.id = %s::uuid)
             and not exists (select 1 from engine.leases l where l.agent_id = a.id and l.released_at is null)
           order by a.heartbeat_at desc, a.id
           for update of a skip locked""", [fresh_s, agent_id, agent_id]).fetchall()


def _pick_task(conn: Conn, agent: dict[str, Any]) -> dict[str, Any] | None:
    return conn.execute(
        """select t.* from engine.tasks t
           where t.state = 'READY' and t.capability = any(%s) and (t.pinned_agent is null or t.pinned_agent = %s)
             and exists (select 1 from engine.agent_projects ap where ap.agent_id = %s and ap.project_id = t.project_id)
             and not exists (select 1 from engine.attempts x where x.task_id = t.id and x.state in ('queued', 'leased', 'running'))
           order by t.priority asc, t.ready_at asc nulls last, t.created_at asc, t.id
           limit 1 for update of t skip locked""", [agent["capabilities"], agent["id"], agent["id"]]).fetchone()


def lease(conn: Conn, agent: dict[str, Any], t: dict[str, Any], actor: str, cid: str | None) -> dict[str, Any]:
    """Create attempt + lease for a locked (agent, READY task) pair. Returns the plain fencing token once."""
    seq = conn.execute("select coalesce(max(seq), 0) + 1 n from engine.attempts where task_id = %s and stage_kind = 'dev'", [t["id"]]).fetchone()
    epoch = conn.execute("select nextval('engine.lease_epoch_seq') e").fetchone()
    seq, epoch = must(seq), must(epoch)
    att = conn.execute("""insert into engine.attempts (task_id, stage_kind, seq, agent_id, lease_epoch, state)
                          values (%s, 'dev', %s, %s, %s, 'leased') returning *""", [t["id"], seq["n"], agent["id"], epoch["e"]]).fetchone()
    att = must(att)
    token = secrets.token_urlsafe(32)
    ls = conn.execute("""insert into engine.leases (agent_id, attempt_id, epoch, fencing_token_hash, expires_at)
                         values (%s, %s, %s, %s, clock_timestamp() + make_interval(secs => %s)) returning *""",
                      [agent["id"], att["id"], epoch["e"], token_hash(token), ACK_TIMEOUT_S]).fetchone()
    ls = must(ls)
    service.transition(conn, t, "LEASED", actor, cid)
    service.emit(conn, t["project_id"], att["id"], 1, "attempt.leased", {"task_id": str(t["id"]), "agent_id": str(agent["id"]), "epoch": epoch["e"]}, cid)
    return {"task_id": str(t["id"]), "attempt_id": str(att["id"]), "agent_id": str(agent["id"]), "epoch": int(epoch["e"]),
            "fencing_token": token, "expires_at": service.iso(ls["expires_at"])}


def schedule(conn: Conn, actor: str, agent_id: Any | None = None, fresh_s: int = AGENT_FRESH_S, cid: str | None = None) -> list[dict[str, Any]]:
    """One scheduler pass inside the caller's transaction. Returns the leases created (with plain tokens)."""
    out = []
    for agent in _eligible_agents(conn, agent_id, fresh_s):
        t = _pick_task(conn, agent)
        if t is None:
            continue
        out.append(lease(conn, agent, t, actor, cid))
    return out
