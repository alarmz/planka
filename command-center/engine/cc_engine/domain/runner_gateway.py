"""Runner gateway (SPEC §5.1, §6.1): claim, ACK, fenced events, heartbeat, finish, lease expiry.

A runner identity may touch only its own attempts. Every write is fenced: the active lease of the attempt must match
the caller's agent, epoch and fencing token. Exit 0 alone never means success; finish never makes a task DONE.
"""
from __future__ import annotations

import secrets
from typing import Any

from psycopg.types.json import Jsonb

from cc_engine.db.conn import Conn, must
from cc_engine.domain import service
from cc_engine.domain.errors import ApiError, conflict, not_found
from cc_engine.scheduler import claim

HEARTBEAT_S, LEASE_S, INACTIVITY_S, TOTAL_S = 15, 60, 600, 5400
NO_SPEC_DIGEST = "0" * 64  # S1 tasks have no approved spec revision yet (Spec Studio arrives in S3)
NO_BASE_SHA = "0" * 40     # S1 has no repo binding (Git integration service arrives in S4)


def touch_agent(conn: Conn, agent_id: Any) -> None:
    conn.execute("update engine.agents set heartbeat_at = now() where id = %s", [agent_id])


def envelope(c: dict[str, Any], t: dict[str, Any], agent: dict[str, Any]) -> dict[str, Any]:
    return {"task_id": c["task_id"], "attempt_id": c["attempt_id"], "epoch": c["epoch"], "spec_digest": NO_SPEC_DIGEST,
            "instructions_ref": f"instr:{service.task_digest(t)}", "allowed_repo": "s1-fake/no-repo",
            "allowed_ref": f"agent/{c['task_id']}/{c['attempt_id']}", "base_sha": NO_BASE_SHA, "stage_kind": "dev",
            "capabilities": sorted(set(agent["capabilities"])),
            "deadlines": {"ack_s": claim.ACK_TIMEOUT_S, "heartbeat_s": HEARTBEAT_S, "lease_s": LEASE_S, "inactivity_s": INACTIVITY_S, "total_s": TOTAL_S},
            "budget": {"max_attempts": t["retry_budget"], "max_tokens": None, "max_cost_usd": None}}


def runner_claim(conn: Conn, agent: dict[str, Any], cid: str) -> dict[str, Any] | None:
    """Return the agent's un-ACKed lease (fencing token rotated, epoch unchanged) or schedule new work for it."""
    touch_agent(conn, agent["id"])
    cur = conn.execute("""select l.*, a.task_id, a.state attempt_state from engine.leases l join engine.attempts a on a.id = l.attempt_id
                          where l.agent_id = %s and l.released_at is null for update of l""", [agent["id"]]).fetchone()
    if cur is not None:
        if cur["attempt_state"] != "leased":
            raise conflict("version_conflict", "agent already holds a running attempt", attempt_id=str(cur["attempt_id"]))
        token = secrets.token_urlsafe(32)  # only the hash is stored; re-delivery rotates it so an older holder is fenced out
        conn.execute("update engine.leases set fencing_token_hash = %s where id = %s", [claim.token_hash(token), cur["id"]])
        c = {"task_id": str(cur["task_id"]), "attempt_id": str(cur["attempt_id"]), "epoch": int(cur["epoch"]), "fencing_token": token,
             "expires_at": service.iso(cur["expires_at"])}
    else:
        got = claim.schedule(conn, actor=f"runner:{agent['id']}", agent_id=agent["id"], fresh_s=claim.AGENT_FRESH_S, cid=cid)
        if not got:
            return None
        c = got[0]
    t = conn.execute("select * from engine.tasks where id = %s", [c["task_id"]]).fetchone()
    t = must(t)
    return {"attempt_id": c["attempt_id"], "epoch": c["epoch"], "fencing_token": c["fencing_token"], "expires_at": c["expires_at"],
            "envelope": envelope(c, t, agent)}


def _fenced(conn: Conn, agent: dict[str, Any], attempt_id: Any, epoch: int, token: str | None) -> dict[str, Any]:
    att = conn.execute("select * from engine.attempts where id = %s for update", [attempt_id]).fetchone()
    if not att or att["agent_id"] != agent["id"]:
        raise not_found("attempt")  # another identity's attempt is invisible, not forbidden
    ls = conn.execute("select * from engine.leases where attempt_id = %s for update", [attempt_id]).fetchone()
    if ls is None or ls["released_at"] is not None:
        raise conflict("version_conflict", "lease is no longer active", attempt_state=att["state"])
    if int(epoch) != int(ls["epoch"]) or (token is not None and claim.token_hash(token) != ls["fencing_token_hash"]):
        raise conflict("version_conflict", "stale epoch or fencing token", current_epoch=int(ls["epoch"]))
    return {"attempt": att, "lease": ls}


def _extend(conn: Conn, lease_id: Any) -> None:
    conn.execute("update engine.leases set expires_at = clock_timestamp() + make_interval(secs => %s) where id = %s", [LEASE_S, lease_id])


def heartbeat(conn: Conn, agent: dict[str, Any], attempt_id: Any, body: dict[str, Any]) -> dict[str, Any]:
    touch_agent(conn, agent["id"])
    f = _fenced(conn, agent, attempt_id, body["epoch"], body["fencing_token"])
    _extend(conn, f["lease"]["id"])
    return {"ok": True}


def events(conn: Conn, agent: dict[str, Any], attempt_id: Any, evs: list[dict[str, Any]], cid: str) -> dict[str, Any]:
    """Fenced, monotonic seq. A resent identical event is accepted idempotently; a gap or a changed resend is 409."""
    touch_agent(conn, agent["id"])
    if not evs:
        return {"accepted": 0}
    epochs = {int(e["epoch"]) for e in evs}
    if len(epochs) != 1 or any(str(e["attempt_id"]) != str(attempt_id) for e in evs):
        raise ApiError(400, "validation_failed", "events must belong to this attempt and one epoch")
    f = _fenced(conn, agent, attempt_id, epochs.pop(), None)
    att, ls = f["attempt"], f["lease"]
    last = conn.execute("select max(seq) m from engine.attempt_events where attempt_id = %s", [attempt_id]).fetchone()
    nxt = 0 if last is None or last["m"] is None else int(last["m"]) + 1
    accepted = 0
    for e in sorted(evs, key=lambda x: int(x["seq"])):
        seq = int(e["seq"])
        if seq < nxt:
            old = conn.execute("select kind, data from engine.attempt_events where attempt_id = %s and seq = %s", [attempt_id, seq]).fetchone()
            if old is None or old["kind"] != e["kind"] or dict(old["data"]) != (e.get("data") or {}):
                raise conflict("version_conflict", "seq already used with different content", seq=seq)
            continue
        if seq != nxt:
            raise conflict("version_conflict", "seq gap", expected_seq=nxt, got=seq)
        if nxt == 0 and e["kind"] != "started":
            raise ApiError(422, "validation_failed", "first event of an attempt must be `started` (the ACK)")
        conn.execute("""insert into engine.attempt_events (attempt_id, seq, epoch, kind, at, raw_ref, failure_class, data)
                        values (%s,%s,%s,%s,%s,%s,%s,%s)""",
                     [attempt_id, seq, ls["epoch"], e["kind"], e["at"], e.get("raw_ref"), e.get("failure_class"), Jsonb(e.get("data") or {})])
        if seq == 0 and att["state"] == "leased":  # first accepted `started` = ACK: LEASED -> RUNNING
            conn.execute("update engine.attempts set state = 'running', started_at = now(), progress_at = now() where id = %s", [attempt_id])
            t = service.lock_task(conn, att["task_id"])
            service.transition(conn, t, "RUNNING", f"runner:{agent['id']}", cid)
            service.emit(conn, t["project_id"], attempt_id, 2, "attempt.started", {"task_id": str(t["id"])}, cid)
        elif e["kind"] not in ("finished",):
            conn.execute("update engine.attempts set progress_at = now() where id = %s", [attempt_id])
        nxt += 1
        accepted += 1
    _extend(conn, ls["id"])
    return {"accepted": accepted}


def _outcome(conn: Conn, attempt_id: Any, exit_code: int, reported: str | None) -> tuple[str, str | None]:
    """(attempt state, failure_class). Success needs exit 0 AND a provider success result; text alone never counts."""
    evs = conn.execute("select kind, failure_class, data from engine.attempt_events where attempt_id = %s order by seq", [attempt_id]).fetchall()
    success = any(e["kind"] == "progress" and (e["data"] or {}).get("result") == "success" for e in evs)
    errors = [e["failure_class"] for e in evs if e["kind"] == "error" and e["failure_class"]]
    if exit_code == 0 and success and not reported:
        return "succeeded", None
    if reported:
        return "failed", reported
    if errors:
        return "failed", errors[-1]
    if exit_code == 0:
        return "failed", "evidence_missing"   # exit 0 without a valid terminal provider result is never a PASS
    return "failed", "unknown_side_effect"     # S1 cannot inspect workspace/Git side effects of a failed process


def finish(conn: Conn, agent: dict[str, Any], attempt_id: Any, key: str, body: dict[str, Any], cid: str) -> dict[str, Any]:
    touch_agent(conn, agent["id"])
    scope = f"finish:{attempt_id}"
    att0 = conn.execute("select id from engine.attempts where id = %s for update", [attempt_id]).fetchone()
    if att0 is None:
        raise not_found("attempt")
    digest, prev = service.idempotent(conn, scope, key, body)
    if prev:
        return prev[1]
    f = _fenced(conn, agent, attempt_id, body["epoch"], body["fencing_token"])
    att, ls = f["attempt"], f["lease"]
    if att["state"] != "running":
        raise conflict("version_conflict", "attempt was never ACKed (no `started` event)", attempt_state=att["state"])
    exit_code = int(body["exit_code"])
    last = conn.execute("select seq, kind, data from engine.attempt_events where attempt_id = %s order by seq desc limit 1", [attempt_id]).fetchone()
    if last is None or last["kind"] != "finished":  # the process exit is recorded exactly once, as the last event
        conn.execute("""insert into engine.attempt_events (attempt_id, seq, epoch, kind, at, data) values (%s,%s,%s,'finished',now(),%s)""",
                     [attempt_id, 0 if last is None else int(last["seq"]) + 1, ls["epoch"], Jsonb({"exit_code": exit_code})])
    elif int((last["data"] or {}).get("exit_code", -999)) != exit_code:
        raise conflict("version_conflict", "finish exit_code differs from the recorded finished event")
    state, fclass = _outcome(conn, attempt_id, exit_code, body.get("failure_class"))
    conn.execute("""update engine.attempts set state = %s, exit_code = %s, failure_class = %s, finished_at = now() where id = %s""",
                 [state, exit_code, fclass, attempt_id])
    conn.execute("update engine.leases set released_at = clock_timestamp() where id = %s", [ls["id"]])
    t = service.lock_task(conn, att["task_id"])
    actor = f"runner:{agent['id']}"
    if t["state"] == "RUNNING":
        # S1: success waits for an independent reviewer (never DONE); failure needs a human because side effects
        # cannot be ruled out yet (SPEC §5.2: retry only when no unknown side effect; no automatic loops).
        service.transition(conn, t, "REVIEW_QUEUED" if state == "succeeded" else "NEEDS_ATTENTION", actor, cid, fclass)
    elif t["state"] == "CANCEL_REQUESTED":
        service.transition(conn, t, "CANCELED", actor, cid, "process exited after cancel request")
    service.emit(conn, t["project_id"], attempt_id, 3, "attempt.finished", {"task_id": str(t["id"]), "state": state, "exit_code": exit_code,
                                                                             "failure_class": fclass}, cid)
    resp = {"attempt_id": str(attempt_id), "attempt_state": state, "failure_class": fclass}
    service.remember(conn, scope, key, digest, 200, resp)
    return resp


def expire_leases(conn: Conn, cid: str | None = None) -> int:
    """Lease sweeper: un-ACKed or silent leases past expiry -> attempt recovery_pending, task RECOVERY_PENDING (SPEC §5.1).
    The old worker may still run, so nothing is re-dispatched automatically."""
    rows = conn.execute("""select l.id lease_id, l.attempt_id, a.task_id from engine.leases l join engine.attempts a on a.id = l.attempt_id
                           where l.released_at is null and l.expires_at < clock_timestamp() for update of l skip locked""").fetchall()
    for r in rows:
        conn.execute("update engine.leases set released_at = clock_timestamp() where id = %s", [r["lease_id"]])
        conn.execute("update engine.attempts set state = 'recovery_pending', failure_class = 'lease_lost' where id = %s", [r["attempt_id"]])
        t = service.lock_task(conn, r["task_id"])
        if t["state"] in ("LEASED", "RUNNING"):
            service.transition(conn, t, "RECOVERY_PENDING", "engine:lease-sweeper", cid, "lease_lost")
    return len(rows)
