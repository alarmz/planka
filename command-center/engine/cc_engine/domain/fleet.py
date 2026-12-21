"""Fleet (ADR-0011 §4, §6, §7): agent states and commands, attentions, and what happens to a task after a failed attempt.

Agent state shown to people is derived: an admin/isolation state (draining, disabled, quarantined, auth_required) wins;
otherwise a stale heartbeat is offline, a held lease is busy, else idle. Only fleet_admin may change agent states.
"""
from __future__ import annotations

import os
import random
from typing import Any

from cc_engine.db.conn import Conn, must
from cc_engine.domain import service
from cc_engine.domain.errors import ApiError, conflict, not_found
from cc_engine.scheduler import policy

AGENT_FRESH_S = 30
PIN_WAIT_S = int(os.environ.get("CC_PIN_WAIT_S", "900"))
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

# Shared with dispatch: an eligible agent can still be offline, busy, or isolated.
AGENT_ONLINE = """
  a.state in ('idle', 'online') and a.heartbeat_at > engine.now() - make_interval(secs => %(fresh_s)s)
"""

AGENT_IDLE = AGENT_ONLINE + """
  and not exists (select 1 from engine.leases l where l.agent_id = a.id and l.released_at is null)
"""  # noqa: S608 - constant SQL

AGENT_CAN_CLAIM = AGENT_IDLE + """
  and not exists (select 1 from engine.attempts x where x.agent_id = a.id and x.state = 'recovery_pending'
                  and x.recovery_reported_at is null)
"""  # noqa: S608 - constant SQL

PINNED_AVAILABLE = f"""
  exists (select 1 from engine.agents a join engine.agent_projects ap
            on ap.agent_id = a.id and ap.project_id = t.project_id
          where a.id = t.pinned_agent and t.capability = any(a.capabilities) and {AGENT_ONLINE})
"""  # noqa: S608 - constant SQL


def is_fleet_admin(conn: Conn, user: dict[str, Any]) -> bool:
    return conn.execute("select 1 from engine.user_roles where user_id = %s and role = 'fleet_admin'", [user["id"]]).fetchone() is not None


def agent_json(a: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(a["id"]), "unix_user": a["unix_user"], "provider": a["provider"], "runtime_version": None,
            "capabilities": list(a["capabilities"]), "state": a["state"], "heartbeat_at": service.iso(a["heartbeat_at"]),
            "remaining_budget": None, "current_attempt_id": str(a["current_attempt_id"]) if a["current_attempt_id"] else None}


def assignment_reasons(t: dict[str, Any], agent: dict[str, Any] | None) -> list[str]:
    """Assignment eligibility is independent of current runner availability."""
    if agent is None or t["project_id"] not in agent["project_ids"]:
        return ["找不到指定的 agent。"]
    reasons = []
    if t["capability"] not in agent["capabilities"]:
        reasons.append(f"此 agent 不具備任務所需的能力：{t['capability']}。")
    if agent["state"] == "disabled":
        reasons.append("此 agent 已停用。")
    if agent["state"] == "draining":
        reasons.append("此 agent 正在排空。")
    return reasons


def assign_errors(conn: Conn, t: dict[str, Any], agent_id: Any) -> list[str]:
    agent = conn.execute("""select a.capabilities, a.state, array[ap.project_id] as project_ids
                            from engine.agents a join engine.agent_projects ap on ap.agent_id = a.id
                            where a.id = %s and ap.project_id = %s""", [agent_id, t["project_id"]]).fetchone()
    return assignment_reasons(t, agent)


def eligible_agents(conn: Conn, t: dict[str, Any]) -> list[dict[str, Any]]:
    rows = conn.execute("""select v.*, array[ap.project_id] as project_ids,
                             exists (select 1 from engine.attempts x where x.agent_id = v.id
                                     and x.state in ('queued', 'leased', 'running')) as busy
                          from (""" + AGENT_VIEW + """) v
                          join engine.agent_projects ap on ap.agent_id = v.id
                          where ap.project_id = %s order by v.unix_user, v.id""", [t["project_id"]]).fetchall()  # noqa: S608 - constant SQL
    return [{"id": str(a["id"]), "unix_user": a["unix_user"], "state": a["state"], "busy": a["busy"], "capabilities": a["capabilities"]}
            for a in rows if not assignment_reasons(t, a)]


def pin_wait_status(blocked: bool, waited_s: float | None, threshold_s: int) -> str:
    if not blocked:
        return "clear"
    if waited_s is None or waited_s < threshold_s:
        return "waiting"
    return "due"


def pin_wait_due(conn: Conn, cid: str | None = None) -> int:
    """Open one warning per observed outage, and resolve it when the block clears."""
    tasks = conn.execute(f"""select t.id, t.project_id, t.ready_at, t.pin_wait_since, engine.now() as observed_at,
                               t.state = 'READY' and t.pinned_agent is not null and not {PINNED_AVAILABLE} as blocked,
                               x.id is not null as warned
                            from engine.tasks t
                            left join engine.attentions x on x.dedup_key = 'pin_wait:' || t.id::text and x.state <> 'resolved'
                            where (t.state = 'READY' and t.pinned_agent is not null) or t.pin_wait_since is not null or x.id is not null
                            for update of t skip locked""", {"fresh_s": AGENT_FRESH_S}).fetchall()  # noqa: S608 - constant SQL
    raised = 0
    for t in tasks:
        obj, key = f"task:{t['id']}", f"pin_wait:{t['id']}"
        since = t["pin_wait_since"]
        if since is not None and ((t["ready_at"] is not None and since < t["ready_at"]) or since > t["observed_at"]):
            since = None
        waited_s = (t["observed_at"] - since).total_seconds() if since is not None else None
        status = pin_wait_status(t["blocked"], waited_s, PIN_WAIT_S)
        if status == "clear" and (t["pin_wait_since"] is not None or t["warned"]):
            clear_pin_wait(conn, t["id"], "pin-wait-sweeper", "指定的 agent 已可接手，或任務已離開 READY。", cid)
        elif status == "waiting" and since is None:
            conn.execute("update engine.tasks set pin_wait_since = %s where id = %s", [t["observed_at"], t["id"]])
            if t["warned"] and t["pin_wait_since"] is not None:
                resolve_key(conn, key, "pin-wait-sweeper", "任務已重新開始等待指定的 agent。")
            conn.execute("""insert into engine.audit (at, actor, action, object, result, correlation_id)
                            values (%s, 'pin-wait-sweeper', 'task.pin_wait_started', %s, %s, %s)""",
                         [t["observed_at"], obj, "指定的 agent 無法接手。", cid])
        elif status == "due" and not t["warned"]:
            active = conn.execute("select 1 from engine.attentions where dedup_key = %s and state <> 'resolved'", [key]).fetchone()
            if active is None:
                fields = {"kind": "pin_wait", "project_id": t["project_id"], "task_id": t["id"]}
                raise_attention(conn, key, "warning", "指定的 agent 無法接手。可改指定或切回自動派工。", **fields)
                raised += 1
    return raised


def clear_pin_wait(conn: Conn, task_id: Any, actor: str, reason: str, cid: str | None) -> None:
    key = f"pin_wait:{task_id}"
    cleared = conn.execute("""update engine.tasks set pin_wait_since = null
                              where id = %s and (pin_wait_since is not null or exists (
                                  select 1 from engine.attentions where dedup_key = %s and state <> 'resolved'))
                              returning id""", [task_id, key]).fetchone()
    if cleared is None:
        return
    service.audit(conn, actor, "task.pin_wait_cleared", f"task:{task_id}", reason, cid)
    resolve_key(conn, key, actor, reason)


def _granted_projects(conn: Conn, user: dict[str, Any]) -> set[str]:
    return {str(r["project_id"]) for r in conn.execute("select project_id from engine.project_grants where user_id = %s", [user["id"]]).fetchall()}


def _project_of_attempt(conn: Conn, attempt_id: Any) -> str | None:
    r = conn.execute("select t.project_id from engine.attempts a join engine.tasks t on t.id = a.task_id where a.id = %s", [attempt_id]).fetchone()
    return str(r["project_id"]) if r else None


def visible_agents(conn: Conn, user: dict[str, Any]) -> list[dict[str, Any]]:
    """fleet_admin sees every agent; others only agents allowed on a project they hold a grant for, and an agent's current
    attempt only when it belongs to one of those projects (SPEC §3.1 cross-project isolation, internal review S4)."""
    if is_fleet_admin(conn, user):
        return conn.execute(AGENT_VIEW + " order by a.unix_user, a.created_at desc").fetchall()  # noqa: S608 - constant SQL
    rows = conn.execute(AGENT_VIEW + """ where exists (select 1 from engine.agent_projects ap join engine.project_grants g on g.project_id = ap.project_id
                                                    where ap.agent_id = a.id and g.user_id = %s)
                                     order by a.unix_user, a.created_at desc""", [user["id"]]).fetchall()  # noqa: S608 - constant SQL
    mine = _granted_projects(conn, user)
    for a in rows:
        if a["current_attempt_id"] and _project_of_attempt(conn, a["current_attempt_id"]) not in mine:
            a["current_attempt_id"] = None
    return rows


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
                    task_id: Any = None, attempt_id: Any = None, kind: str = "fault") -> None:
    """One record per fault key (ADR-0012 §9): a repeat counts an occurrence, refreshes the evidence links and re-opens a
    record that was acked or resolved: ack is not resolution, and a fault that comes back is news."""
    conn.execute("""insert into engine.attentions (dedup_key, severity, message, project_id, agent_id, task_id, attempt_id, kind)
                    values (%s, %s, %s, %s, %s, %s, %s, %s)
                    on conflict (dedup_key) do update set occurrences = engine.attentions.occurrences + 1, last_seen_at = clock_timestamp(),
                      message = excluded.message, severity = excluded.severity, kind = excluded.kind,
                      task_id = coalesce(excluded.task_id, engine.attentions.task_id),
                      attempt_id = coalesce(excluded.attempt_id, engine.attentions.attempt_id),
                      reopened_count = engine.attentions.reopened_count + (engine.attentions.state <> 'open')::int,
                      state = 'open', resolved_at = null, resolved_by = null, resolution = null""",
                 [dedup_key, severity, message, project_id, agent_id, task_id, attempt_id, kind])


def condition_active(conn: Conn, x: dict[str, Any]) -> bool:
    """Is the fault behind an attention still present? Only then is `resolve` refused (409 condition_active)."""
    if x.get("kind") == "question":
        return conn.execute("select 1 from engine.task_questions where task_id = %s and state = 'open'", [x["task_id"]]).fetchone() is not None
    if x.get("kind") == "pin_wait":
        row = conn.execute(f"""select 1 from engine.tasks t where t.id = %(task_id)s and t.state = 'READY'
                               and t.pinned_agent is not null and not {PINNED_AVAILABLE}""",  # noqa: S608 - constant SQL
                           {"task_id": x["task_id"], "fresh_s": AGENT_FRESH_S}).fetchone()
        return row is not None
    if x["dedup_key"].startswith("question_limit:") and x["task_id"]:  # 問題過多: stays until a person moves the task on
        t = conn.execute("select state from engine.tasks where id = %s", [x["task_id"]]).fetchone()
        return bool(t and t["state"] == "NEEDS_ATTENTION")
    kind = x["dedup_key"].rsplit(":", 1)[-1]
    if kind == "auth_required" and x["agent_id"]:
        a = conn.execute("select state from engine.agents where id = %s", [x["agent_id"]]).fetchone()
        return bool(a and a["state"] == "auth_required")
    if kind in ("tree_not_clear", "cancel_unconfirmed") and x["agent_id"]:
        a = conn.execute("select state from engine.agents where id = %s", [x["agent_id"]]).fetchone()
        return bool(a and a["state"] == "quarantined")
    if kind == "card_deleted" and x["task_id"]:
        t = conn.execute("select card_state from engine.tasks where id = %s", [x["task_id"]]).fetchone()
        return bool(t and t["card_state"] == "deleted")
    if kind == "retry_budget_exhausted" and x["task_id"]:
        t = conn.execute("select state from engine.tasks where id = %s", [x["task_id"]]).fetchone()
        return bool(t and t["state"] == "NEEDS_ATTENTION")
    return False


def resolve_key(conn: Conn, dedup_key: str, actor: str, resolution: str) -> None:
    """Resolution recorded together with the decision that removed the condition (e.g. restore card / cancel task)."""
    conn.execute("""update engine.attentions set state = 'resolved', resolved_by = %s, resolved_at = clock_timestamp(), resolution = %s
                    where dedup_key = %s and state <> 'resolved'""", [actor, resolution, dedup_key])


def attention_json(a: dict[str, Any]) -> dict[str, Any]:
    links = {k: str(a[k]) for k in ("project_id", "agent_id", "task_id", "attempt_id") if a[k]}
    return {"id": str(a["id"]), "dedup_key": a["dedup_key"], "severity": a["severity"], "state": a["state"], "message": a["message"],
            "links": links, "created_at": service.iso(a["created_at"]), "occurrences": a.get("occurrences", 1),
            "last_seen_at": service.iso(a.get("last_seen_at")), "acked_by": a.get("acked_by"), "resolved_by": a.get("resolved_by"),
            "resolution": a.get("resolution"), "project_id": str(a["project_id"]) if a["project_id"] else None}


def visible_attentions(conn: Conn, user: dict[str, Any], state: str | None) -> list[dict[str, Any]]:
    """A project attention is visible by a grant on that project only. An agent-level one (no project) is visible to users of
    the agent's projects, with links into projects they hold no grant for removed (SPEC §3.1, internal review S4)."""
    admin = is_fleet_admin(conn, user)
    rows = conn.execute("""select * from engine.attentions x
                           where (%s::text is null or x.state = %s::text)
                             and (%s or exists (select 1 from engine.project_grants g where g.user_id = %s and (g.project_id = x.project_id
                                  or (x.project_id is null and g.project_id in (select ap.project_id from engine.agent_projects ap
                                                                                 where ap.agent_id = x.agent_id)))))
                           order by x.created_at desc limit 500""", [state, state, admin, user["id"]]).fetchall()
    if admin:
        return rows
    mine = _granted_projects(conn, user)
    for x in rows:
        if x["project_id"] is None and x["task_id"]:
            r = conn.execute("select project_id from engine.tasks where id = %s", [x["task_id"]]).fetchone()
            if not r or str(r["project_id"]) not in mine:
                x["task_id"] = x["attempt_id"] = None
    return rows


def _visible(conn: Conn, user: dict[str, Any], x: dict[str, Any] | None) -> bool:
    return bool(x) and any(v["id"] == x["id"] for v in visible_attentions(conn, user, None))  # type: ignore[index]


def _project_role(conn: Conn, user: dict[str, Any], project_id: Any) -> str | None:
    g = conn.execute("select role from engine.project_grants where user_id = %s and project_id = %s", [user["id"], project_id]).fetchone()
    return str(g["role"]) if g else None


def ack_attention(conn: Conn, user: dict[str, Any], attention_id: Any, cid: str) -> dict[str, Any]:
    x = conn.execute("select * from engine.attentions where id = %s for update", [attention_id]).fetchone()
    if not x or not _visible(conn, user, x):
        raise not_found("attention")
    if x["agent_id"] and not is_fleet_admin(conn, user):
        raise ApiError(403, "forbidden", "fleet_admin role required")
    if not x["agent_id"] and not is_fleet_admin(conn, user) and _project_role(conn, user, x["project_id"]) in (None, "viewer"):
        raise ApiError(403, "forbidden", "operator role required")  # a viewer only reads (review S3)
    if x["state"] == "open":
        x = must(conn.execute("""update engine.attentions set state = 'acked', acked_by = %s, acked_at = clock_timestamp()
                                 where id = %s returning *""", [user["username"], attention_id]).fetchone())
        service.audit(conn, f"user:{user['username']}", "attention.ack", f"attention:{attention_id}", "acked", cid)
    return attention_json(x)


def resolve_attention(conn: Conn, user: dict[str, Any], attention_id: Any, reason: str | None, cid: str) -> dict[str, Any]:
    x = conn.execute("select * from engine.attentions where id = %s for update", [attention_id]).fetchone()
    if not x or not _visible(conn, user, x):
        raise not_found("attention")
    if x["agent_id"] and not is_fleet_admin(conn, user):
        raise ApiError(403, "forbidden", "fleet_admin role required")
    if not x["agent_id"] and not is_fleet_admin(conn, user) and _project_role(conn, user, x["project_id"]) != "owner":
        raise ApiError(403, "forbidden", "owner role required")  # ADR-0012 §9: resolve is owner/fleet_admin only (review S3)
    if x["state"] == "resolved":
        return attention_json(x)
    if condition_active(conn, x):
        raise conflict("condition_active", "the fault is still present; fix it first (ack only acknowledges)")
    x = must(conn.execute("""update engine.attentions set state = 'resolved', resolved_by = %s, resolved_at = clock_timestamp(), resolution = %s
                             where id = %s returning *""", [user["username"], reason or "resolved", attention_id]).fetchone())
    service.audit(conn, f"user:{user['username']}", "attention.resolve", f"attention:{attention_id}", reason or "resolved", cid)
    return attention_json(x)


# ---------------------------------------------------------------- after a failed attempt (ADR-0011 §7)
_STAGE_INFRA = tuple(sorted(policy._BACKOFF | policy._RERUN | policy._ISOLATE))  # noqa: SLF001 - same policy, one place


def after_stage_failure(conn: Conn, t: dict[str, Any], att: dict[str, Any], fclass: str | None, actor: str, cid: str | None) -> dict[str, Any]:
    """A review/validation attempt failed and its process is confirmed stopped (ADR-0015 §9, internal review E4): infra failures
    retry in the same stage queue, at most twice per candidate; never back to dev."""
    used = must(conn.execute("""select count(*) n from engine.attempts where task_id = %s and stage_kind = %s and id <> %s
                                and candidate_sha is not distinct from %s and failure_class = any(%s)""",
                             [t["id"], att["stage_kind"], att["id"], t.get("candidate_sha"), list(_STAGE_INFRA)]).fetchone())["n"]
    d = policy.stage_retry_decision(fclass, att["stage_kind"], int(used))
    if d.agent_state and att["agent_id"]:
        set_agent_state(conn, att["agent_id"], d.agent_state, actor, f"attempt {att['id']}: {fclass}", cid)
    if d.attention == "auth_required" and att["agent_id"]:
        raise_attention(conn, f"agent:{att['agent_id']}:auth_required", "critical",
                        f"agent needs re-authentication by an administrator ({fclass}); it receives no work until enabled",
                        agent_id=att["agent_id"], task_id=t["id"], attempt_id=att["id"])
    if d.attention == "stage_retry_exhausted":
        raise_attention(conn, f"task:{t['id']}:stage_retry_exhausted", "warning",
                        f"{att['stage_kind']} stage failed {int(used) + 1} times on infrastructure ({fclass})",
                        project_id=t["project_id"], task_id=t["id"], attempt_id=att["id"])
    return service.transition(conn, t, d.task_state, actor, cid, f"{att['stage_kind']} stage: {fclass}")


def after_failure(conn: Conn, t: dict[str, Any], att: dict[str, Any], fclass: str | None, actor: str, cid: str | None) -> dict[str, Any]:
    """Apply the retry policy to a locked task whose attempt failed and whose process is confirmed stopped."""
    from cc_engine.domain.pipeline import dev_attempts

    used = dev_attempts(conn, t["id"])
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
