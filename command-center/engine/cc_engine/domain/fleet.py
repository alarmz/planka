"""Fleet (ADR-0011 §4, §6, §7): agent states and commands, attentions, and what happens to a task after a failed attempt.

Agent state shown to people is derived: an admin/isolation state (draining, disabled, quarantined, auth_required) wins;
otherwise a stale heartbeat is offline, a held lease is busy, else idle. Only fleet_admin may change agent states.
"""
from __future__ import annotations

import random
from typing import Any

from cc_engine.db.conn import Conn, must
from cc_engine.domain import service
from cc_engine.domain.errors import ApiError, conflict, not_found
from cc_engine.scheduler import policy

AGENT_FRESH_S = 30
HELD = ("draining", "disabled", "quarantined", "auth_required")
AGENT_COMMANDS = {"drain": "draining", "enable": "idle", "disable": "disabled", "quarantine": "quarantined"}

AGENT_VIEW = f"""
  select a.id, a.unix_user, a.provider, a.capabilities, a.state stored_state, a.heartbeat_at, l.attempt_id current_attempt_id,
         case when a.state in {HELD!r} then a.state
              when a.state = 'offline' or a.heartbeat_at is null or a.heartbeat_at < engine.now() - make_interval(secs => {AGENT_FRESH_S})
                then 'offline'
              when l.attempt_id is not null then 'busy'
              else 'idle' end as state
  from engine.agents a left join engine.leases l on l.agent_id = a.id and l.released_at is null
"""  # noqa: S608 - interpolates module constants only; values are bound parameters


def is_fleet_admin(conn: Conn, user: dict[str, Any]) -> bool:
    return conn.execute("select 1 from engine.user_roles where user_id = %s and role = 'fleet_admin'", [user["id"]]).fetchone() is not None


def agent_json(a: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(a["id"]), "unix_user": a["unix_user"], "provider": a["provider"], "runtime_version": None,
            "capabilities": list(a["capabilities"]), "state": a["state"], "heartbeat_at": service.iso(a["heartbeat_at"]),
            "remaining_budget": None, "current_attempt_id": str(a["current_attempt_id"]) if a["current_attempt_id"] else None}


def visible_agents(conn: Conn, user: dict[str, Any]) -> list[dict[str, Any]]:
    """fleet_admin sees every agent; others only agents allowed on a project they hold a grant for."""
    if is_fleet_admin(conn, user):
        return conn.execute(AGENT_VIEW + " order by a.unix_user, a.created_at desc").fetchall()  # noqa: S608 - constant SQL
    return conn.execute(AGENT_VIEW + """ where exists (select 1 from engine.agent_projects ap join engine.project_grants g on g.project_id = ap.project_id
                                                    where ap.agent_id = a.id and g.user_id = %s)
                                     order by a.unix_user, a.created_at desc""", [user["id"]]).fetchall()  # noqa: S608 - constant SQL


def unconfirmed_stop(conn: Conn, *, agent_id: Any = None, task_id: Any = None) -> bool:
    """An attempt lost its lease and its worker has not confirmed it stopped: it may still be running."""
    row = conn.execute("""select 1 from engine.attempts where state = 'recovery_pending' and recovery_reported_at is null
                          and (%s::uuid is null or agent_id = %s::uuid) and (%s::uuid is null or task_id = %s::uuid) limit 1""",
                       [agent_id, agent_id, task_id, task_id]).fetchone()
    return row is not None


def agent_command(conn: Conn, agent_id: Any, cmd: str, actor: str, reason: str | None, cid: str) -> dict[str, Any]:
    a = conn.execute("select * from engine.agents where id = %s for update", [agent_id]).fetchone()
    if not a:
        raise not_found("agent")
    if cmd == "enable" and unconfirmed_stop(conn, agent_id=agent_id):
        raise conflict("unconfirmed_stop", "an attempt of this agent may still be running; its stop is not confirmed")
    new = AGENT_COMMANDS[cmd]
    conn.execute("update engine.agents set state = %s where id = %s", [new, agent_id])
    service.audit(conn, actor, f"agent.{cmd}", f"agent:{agent_id}", new + (f" ({reason[:200]})" if reason else ""), cid)
    service.emit(conn, None, agent_id, 1, "agent.state_changed", {"state": new, "command": cmd}, cid)
    return {"accepted": True, "agent_id": str(agent_id), "state": new}


def set_agent_state(conn: Conn, agent_id: Any, state: str, actor: str, why: str, cid: str | None) -> None:
    conn.execute("update engine.agents set state = %s where id = %s", [state, agent_id])
    service.audit(conn, actor, f"agent.{state}", f"agent:{agent_id}", why, cid)


# ---------------------------------------------------------------- attentions
def raise_attention(conn: Conn, dedup_key: str, severity: str, message: str, *, project_id: Any = None, agent_id: Any = None,
                    task_id: Any = None, attempt_id: Any = None) -> None:
    conn.execute("""insert into engine.attentions (dedup_key, severity, message, project_id, agent_id, task_id, attempt_id)
                    values (%s, %s, %s, %s, %s, %s, %s) on conflict (dedup_key) do nothing""",
                 [dedup_key, severity, message, project_id, agent_id, task_id, attempt_id])


def attention_json(a: dict[str, Any]) -> dict[str, Any]:
    links = {k: str(a[k]) for k in ("project_id", "agent_id", "task_id", "attempt_id") if a[k]}
    return {"id": str(a["id"]), "dedup_key": a["dedup_key"], "severity": a["severity"], "state": a["state"], "message": a["message"],
            "links": links, "created_at": service.iso(a["created_at"])}


def visible_attentions(conn: Conn, user: dict[str, Any], state: str | None) -> list[dict[str, Any]]:
    admin = is_fleet_admin(conn, user)
    return conn.execute("""select * from engine.attentions x
                           where (%s::text is null or x.state = %s::text)
                             and (%s or exists (select 1 from engine.project_grants g where g.user_id = %s and (g.project_id = x.project_id
                                  or g.project_id in (select ap.project_id from engine.agent_projects ap where ap.agent_id = x.agent_id))))
                           order by x.created_at desc limit 500""", [state, state, admin, user["id"]]).fetchall()


def ack_attention(conn: Conn, user: dict[str, Any], attention_id: Any, cid: str) -> dict[str, Any]:
    x = conn.execute("select * from engine.attentions where id = %s for update", [attention_id]).fetchone()
    if not x or x not in visible_attentions(conn, user, None):
        raise not_found("attention")
    if x["agent_id"] and not is_fleet_admin(conn, user):
        raise ApiError(403, "forbidden", "fleet_admin role required")
    if x["state"] == "open":
        x = must(conn.execute("""update engine.attentions set state = 'acked', acked_by = %s, acked_at = clock_timestamp()
                                 where id = %s returning *""", [user["username"], attention_id]).fetchone())
        service.audit(conn, f"user:{user['username']}", "attention.ack", f"attention:{attention_id}", "acked", cid)
    return attention_json(x)


# ---------------------------------------------------------------- after a failed attempt (ADR-0011 §7)
def after_failure(conn: Conn, t: dict[str, Any], att: dict[str, Any], fclass: str | None, actor: str, cid: str | None) -> dict[str, Any]:
    """Apply the retry policy to a locked task whose attempt failed and whose process is confirmed stopped."""
    used = must(conn.execute("select count(*) n from engine.attempts where task_id = %s and stage_kind = 'dev'", [t["id"]]).fetchone())["n"]
    d = policy.retry_decision(fclass, int(used), int(t["retry_budget"]))
    if d.agent_state and att["agent_id"]:
        set_agent_state(conn, att["agent_id"], d.agent_state, actor, f"attempt {att['id']}: {fclass}", cid)
    if d.attention == "auth_required" and att["agent_id"]:
        raise_attention(conn, f"agent:{att['agent_id']}:auth_required", "critical",
                        f"agent needs re-authentication by an administrator ({fclass}); it receives no work until enabled",
                        agent_id=att["agent_id"], task_id=t["id"], attempt_id=att["id"])
    if d.attention == "retry_budget_exhausted":
        raise_attention(conn, f"task:{t['id']}:retry_budget_exhausted", "warning", f"retry budget exhausted after {used} attempts ({fclass})",
                        project_id=t["project_id"], task_id=t["id"], attempt_id=att["id"])
    new = service.transition(conn, t, d.task_state, actor, cid, fclass)
    if d.task_state == "READY" and d.backoff:
        ra = conn.execute("""select (data->>'retry_after_s')::numeric s from engine.attempt_events
                             where attempt_id = %s and kind = 'error' and data ? 'retry_after_s' order by seq desc limit 1""",
                          [att["id"]]).fetchone()
        n_backoff = must(conn.execute("""select count(*) n from engine.attempts where task_id = %s and failure_class in
                                         ('provider_429', 'transient_network', 'provider_5xx')""", [t["id"]]).fetchone())["n"]
        secs = policy.backoff_s(max(1, int(n_backoff)), float(ra["s"]) if ra and ra["s"] is not None else None,
                                random.uniform(0, policy.MAX_JITTER))  # noqa: S311 - jitter, not security
        conn.execute("update engine.tasks set not_before = engine.now() + make_interval(secs => %s), wait_reason = 'retry_backoff' where id = %s",
                     [secs, t["id"]])
    return new
