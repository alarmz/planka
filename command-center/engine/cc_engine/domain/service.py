"""Domain transition service (SPEC §4): the ONLY code path that changes task/approval state.

Every mutation runs inside the caller's DB transaction, locks the aggregate row (FOR UPDATE), checks
version + idempotency + state machine, writes the new state and an outbox event in the same transaction.
UI, CLI, Planka webhook and scheduler all call into here; nothing else writes engine.tasks.state.
"""
from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from psycopg.types.json import Jsonb

from cc_engine.db.conn import Conn, must
from cc_engine.domain import state_machine
from cc_engine.domain.canonical import sha256_hex
from cc_engine.domain.errors import ApiError, conflict, invalid_transition, not_found

POLICY_VERSION = "s1-default"

# command -> target state (by current state where it differs)
_COMMAND_TARGET: dict[str, dict[str, str]] = {
    "submit": {"*": "WAIT_APPROVAL"},
    "ready": {"*": "READY"},
    "hold": {"*": "HOLD"},
    "retry": {"*": "READY"},
    "cancel": {"RUNNING": "CANCEL_REQUESTED", "LEASED": "CANCEL_REQUESTED", "*": "CANCELED"},
}
_RETRY_FROM = {"NEEDS_ATTENTION"}
_READY_FROM = {"HOLD", "BLOCKED"}


def iso(ts: datetime | None) -> str | None:
    return None if ts is None else ts.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def task_json(t: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(t["id"]), "project_id": str(t["project_id"]), "planka_card_id": t["planka_card_id"], "spec_revision_id": None,
            "requirement_ids": list(t["requirement_ids"] or []), "state": t["state"], "priority": t["priority"], "version": t["version"],
            "block_reasons": [], "approval_id": str(t["approval_id"]) if t["approval_id"] else None, "release_policy": t["release_policy"],
            "title": t["title"], "capability": t["capability"], "created_at": iso(t["created_at"]), "updated_at": iso(t["updated_at"])}


def approval_json(a: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(a["id"]), "subject": a["subject"], "digest": a["digest"], "policy_version": a["policy_version"],
            **({"approver": a["approver"]} if a["approver"] else {}), "decision": a["decision"], "version": a["version"],
            "reason": a["reason"], "created_at": iso(a["created_at"]), "superseded_at": iso(a["superseded_at"])}


def emit(conn: Conn, project_id: Any, aggregate_id: Any, version: int, typ: str, payload: dict[str, Any], cid: str | None) -> None:
    conn.execute("""insert into engine.outbox (project_id, aggregate_id, aggregate_version, type, payload, correlation_id)
                    values (%s, %s, %s, %s, %s, %s)""", [project_id, aggregate_id, version, typ, Jsonb(payload), cid])


def audit(conn: Conn, actor: str, action: str, obj: str, result: str, cid: str | None) -> None:
    conn.execute("insert into engine.audit (actor, action, object, result, correlation_id) values (%s,%s,%s,%s,%s)",
                 [actor, action, obj, result, cid])


def lock_task(conn: Conn, task_id: Any) -> dict[str, Any]:
    t = conn.execute("select * from engine.tasks where id = %s for update", [task_id]).fetchone()
    if not t:
        raise not_found("task")
    return t


def transition(conn: Conn, t: dict[str, Any], to: str, actor: str, cid: str | None, reason: str | None = None) -> dict[str, Any]:
    """Locked task row -> new row. Raises 422 for transitions outside the state machine."""
    try:
        state_machine.check(t["state"], to)
    except state_machine.InvalidTransition:
        raise invalid_transition(t["state"], to) from None
    new = conn.execute("""update engine.tasks set state = %s, version = version + 1, updated_at = now(),
                          ready_at = case when %s = 'READY' then now() else ready_at end
                          where id = %s and version = %s returning *""", [to, to, t["id"], t["version"]]).fetchone()
    if not new:  # row is locked by the caller, so this only happens if the caller did not lock it
        raise conflict("version_conflict", "task changed concurrently", current_version=t["version"])
    emit(conn, t["project_id"], t["id"], new["version"], "task.transitioned",
         {"from": t["state"], "to": to, "actor": actor, **({"reason": reason} if reason else {})}, cid)
    return new


def create_task(conn: Conn, project_id: Any, body: dict[str, Any], actor_id: Any, cid: str) -> dict[str, Any]:
    t = conn.execute("""insert into engine.tasks (project_id, title, capability, acceptance_policy, priority, retry_budget, requirement_ids,
                        pinned_agent, created_by) values (%s,%s,%s,%s,%s,%s,%s,%s,%s) returning *""",
                     [project_id, body["title"], body["capability"], body["acceptance_policy"], body.get("priority", 2),
                      body.get("retry_budget", 3), body.get("requirement_ids", []), body.get("pinned_agent"), actor_id]).fetchone()
    t = must(t)
    emit(conn, project_id, t["id"], t["version"], "task.created", {"title": t["title"]}, cid)
    return t


def task_digest(t: dict[str, Any]) -> str:
    return sha256_hex({"task_id": str(t["id"]), "title": t["title"], "capability": t["capability"], "acceptance_policy": t["acceptance_policy"],
                       "requirement_ids": list(t["requirement_ids"] or []), "priority": t["priority"], "policy_version": POLICY_VERSION})


def run_command(conn: Conn, task_id: Any, key: str, body: dict[str, Any], actor: str, cid: str) -> tuple[int, dict[str, Any]]:
    """POST /tasks/{id}/commands. Same key + same payload replays the stored result; different payload -> 409."""
    t = lock_task(conn, task_id)  # serializes every command (and every replay) of this task
    digest = sha256_hex(body)
    prev = conn.execute("select request_digest, status_code, response_json from engine.command_results where task_id = %s and idempotency_key = %s",
                        [task_id, key]).fetchone()
    if prev:
        if prev["request_digest"] != digest:
            raise conflict("idempotency_conflict", "Idempotency-Key was already used with a different payload")
        return int(prev["status_code"]), dict(prev["response_json"])
    if body["expected_version"] != t["version"]:
        raise conflict("version_conflict", "expected_version is stale", current_version=t["version"])
    cmd = body["command"]
    if cmd not in _COMMAND_TARGET:
        raise ApiError(422, "validation_failed", f"command {cmd!r} is not available in this stage", {"command": cmd})
    if cmd == "ready" and t["state"] not in _READY_FROM:
        raise invalid_transition(t["state"], "READY")
    if cmd == "retry" and t["state"] not in _RETRY_FROM:
        raise invalid_transition(t["state"], "READY")
    targets = _COMMAND_TARGET[cmd]
    new = transition(conn, t, targets.get(t["state"], targets["*"]), actor, cid, body.get("reason"))
    if cmd == "submit":
        a = conn.execute("""insert into engine.approvals (project_id, task_id, subject, digest, policy_version)
                            values (%s,%s,%s,%s,%s) returning id""", [t["project_id"], t["id"], f"task:{t['id']}", task_digest(t), POLICY_VERSION]).fetchone()
        a = must(a)
        conn.execute("update engine.tasks set approval_id = %s where id = %s", [a["id"], t["id"]])
        emit(conn, t["project_id"], a["id"], 1, "approval.requested", {"task_id": str(t["id"])}, cid)
    resp = {"accepted": True, "version": new["version"], "state": new["state"], "status": "confirmed"}
    conn.execute("""insert into engine.command_results (task_id, idempotency_key, request_digest, command, actor, status_code, response_json)
                    values (%s,%s,%s,%s,%s,%s,%s)""", [task_id, key, digest, cmd, actor, 200, Jsonb(resp)])
    audit(conn, actor, f"task.{cmd}", f"task:{task_id}", new["state"], cid)
    return 200, resp


def idempotent(conn: Conn, scope: str, key: str, body: dict[str, Any]) -> tuple[str, tuple[int, dict[str, Any]] | None]:
    """Generic idempotency record lookup for non-task-command endpoints. Caller holds the aggregate lock."""
    digest = sha256_hex(body)
    prev = conn.execute("select request_digest, status_code, response_json from engine.idempotency where scope = %s and idempotency_key = %s",
                        [scope, key]).fetchone()
    if prev:
        if prev["request_digest"] != digest:
            raise conflict("idempotency_conflict", "Idempotency-Key was already used with a different payload")
        return digest, (int(prev["status_code"]), dict(prev["response_json"]))
    return digest, None


def remember(conn: Conn, scope: str, key: str, digest: str, status: int, resp: dict[str, Any]) -> None:
    conn.execute("insert into engine.idempotency (scope, idempotency_key, request_digest, status_code, response_json) values (%s,%s,%s,%s,%s)",
                 [scope, key, digest, status, Jsonb(resp)])


def decide_approval(conn: Conn, approval_id: Any, key: str, body: dict[str, Any], actor: str, cid: str) -> tuple[int, dict[str, Any]]:
    a = conn.execute("select * from engine.approvals where id = %s for update", [approval_id]).fetchone()
    if not a:
        raise not_found("approval")
    digest, prev = idempotent(conn, f"approval:{approval_id}", key, body)
    if prev:
        return prev
    if body["expected_version"] != a["version"]:
        raise conflict("version_conflict", "expected_version is stale", current_version=a["version"])
    if a["decision"] != "pending":
        raise conflict("version_conflict", "approval already decided", decision=a["decision"])
    t = lock_task(conn, a["task_id"])
    if body["digest"] != a["digest"] or body["digest"] != task_digest(t):
        raise conflict("version_conflict", "digest does not match the approved subject")
    decision = body["decision"]
    new = conn.execute("""update engine.approvals set decision = %s, approver = %s, reason = %s, version = version + 1, decided_at = now()
                          where id = %s returning *""", [decision, actor, body.get("reason"), approval_id]).fetchone()
    new = must(new)
    emit(conn, a["project_id"], a["id"], new["version"], "approval.decided", {"decision": decision, "task_id": str(t["id"])}, cid)
    if decision == "approve":  # ADR-0010 §3: approved -> HOLD until released (release_policy manual), READY when auto
        transition(conn, t, "READY" if t["release_policy"] == "auto" else "HOLD", actor, cid, "approved")
    resp = approval_json(new)
    remember(conn, f"approval:{approval_id}", key, digest, 200, resp)
    audit(conn, actor, f"approval.{decision}", f"approval:{approval_id}", "ok", cid)
    return 200, resp
