"""Dependencies and release rules (SPEC §5 BLOCKED, ADR-0012 §2, §4, §10).

Every change to a project's dependency graph and every release decision that reads it take the per-project DAG lock
(the project row, FOR UPDATE) first, so two concurrent edits can never both pass the cycle check.
"""
from __future__ import annotations

from typing import Any

from cc_engine.db.conn import Conn, must
from cc_engine.domain import dag, service
from cc_engine.domain.errors import ApiError, conflict, invalid_transition, not_found

EDITABLE = ("DRAFT", "WAIT_APPROVAL", "HOLD", "BLOCKED", "READY")


def dag_lock(conn: Conn, project_id: Any) -> None:
    conn.execute("select id from engine.projects where id = %s for update", [project_id])


def unmet(conn: Conn, task_id: Any) -> list[dict[str, Any]]:
    return conn.execute("""select p.id, p.state from engine.dependencies d join engine.tasks p on p.id = d.prerequisite_id
                           where d.task_id = %s and p.state <> 'DONE' order by p.created_at, p.id""", [task_id]).fetchall()


def _reasons(rows: list[dict[str, Any]]) -> list[str]:
    return [(f"prerequisite_canceled:{r['id']}" if r["state"] in ("CANCELED", "FAILED") else f"waiting_on:{r['id']}") for r in rows]


def spec_gate(conn: Conn, t: dict[str, Any]) -> None:
    """Unapproved or changed specification → no execution (ADR-0012 §2)."""
    if not t.get("spec_revision_id"):
        return
    r = must(conn.execute("select spec_id, revision, status from engine.spec_revisions where id = %s", [t["spec_revision_id"]]).fetchone())
    if r["status"] == "draft":
        raise ApiError(422, "spec_not_approved", "the task's specification revision is not approved")
    newer = conn.execute("select 1 from engine.spec_revisions where spec_id = %s and revision > %s limit 1", [r["spec_id"], r["revision"]]).fetchone()
    if newer or r["status"] != "approved":
        raise ApiError(422, "spec_revision_changed", "the specification changed after this task was approved; re-approve and replan")


def approved_gate(conn: Conn, t: dict[str, Any]) -> None:
    """SPEC §5: nothing is released without an approve decision bound to the task's current digest (review E1)."""
    aid = t.get("approval_id")
    a = conn.execute("select decision, digest, subject from engine.approvals where id = %s", [aid]).fetchone() if aid else None
    # a task approval binds the task digest; a spec-revision approval (planned tasks) is checked by spec_gate
    if not a or a["decision"] != "approve" or (a["subject"] == f"task:{t['id']}" and a["digest"] != service.task_digest(t)):
        raise ApiError(409, "approval_required", "the task has no approve decision for its current definition",
                       {"decision": a["decision"] if a else None})


def request_ready(conn: Conn, t: dict[str, Any], actor: str, cid: str | None) -> dict[str, Any]:
    dag_lock(conn, t["project_id"])
    approved_gate(conn, t)
    spec_gate(conn, t)
    open_ = unmet(conn, t["id"])
    if open_:  # HOLD -> READY -> BLOCKED: both reviewed edges (SPEC §5); never dispatchable in between (same transaction)
        new = t if t["state"] == "BLOCKED" else service.transition(conn, service.transition(conn, t, "READY", actor, cid),
                                                                     "BLOCKED", actor, cid, "prerequisites pending")
    else:
        new = service.transition(conn, t, "READY", actor, cid)
    return must(conn.execute("""update engine.tasks set ready_requested = %s, block_reasons = %s, version = version + %s
                                where id = %s returning *""",
                             [bool(open_), _reasons(open_), 1 if new is t else 0, t["id"]]).fetchone())


def after_terminal(conn: Conn, done: dict[str, Any], actor: str, cid: str | None) -> None:
    """A prerequisite reached DONE / CANCELED / FAILED: release dependents whose prerequisites are now all DONE, or record
    why they stay blocked. Only DONE releases; a canceled prerequisite needs replan or new dependencies."""
    deps = conn.execute("""select t.* from engine.dependencies d join engine.tasks t on t.id = d.task_id
                           where d.prerequisite_id = %s and t.state = 'BLOCKED' for update of t""", [done["id"]]).fetchall()
    for t in deps:
        open_ = unmet(conn, t["id"])
        if not open_ and t["ready_requested"]:
            try:  # ADR-0012 §2: a newer specification revision keeps it blocked until replan (internal review E8)
                spec_gate(conn, t)
            except ApiError as e:
                conn.execute("update engine.tasks set block_reasons = %s where id = %s", [[e.code], t["id"]])
                continue
            new = service.transition(conn, t, "READY", actor, cid, f"prerequisite {done['id']} DONE")
            conn.execute("update engine.tasks set block_reasons = '{}', ready_requested = false where id = %s", [new["id"]])
        else:
            conn.execute("update engine.tasks set block_reasons = %s where id = %s", [_reasons(open_), t["id"]])


def set_dependencies(conn: Conn, t: dict[str, Any], prereq_ids: list[str], expected_version: int, actor: str, cid: str,
                     visible: list[Any]) -> dict[str, Any]:
    dag_lock(conn, t["project_id"])
    t = service.lock_task(conn, t["id"])
    if expected_version != t["version"]:
        raise conflict("version_conflict", "expected_version is stale", current_version=t["version"])
    if t["state"] not in EDITABLE:
        raise ApiError(422, "dependencies_frozen", "dependencies can only change before the task starts", {"state": t["state"]})
    if str(t["id"]) in prereq_ids:
        raise ApiError(422, "self_dependency", "a task cannot depend on itself")
    rows = conn.execute("select id, project_id from engine.tasks where id = any(%s::uuid[])", [prereq_ids]).fetchall() if prereq_ids else []
    found = {str(r["id"]): r for r in rows}
    vis = {str(v) for v in visible}
    for pid in prereq_ids:
        r = found.get(pid)
        if r is None or str(r["project_id"]) not in vis:
            raise not_found("task")
        if r["project_id"] != t["project_id"]:
            raise ApiError(422, "cross_project", "dependencies across projects are not allowed (V1)")
    edges = [(str(e["task_id"]), str(e["prerequisite_id"])) for e in
             conn.execute("select task_id, prerequisite_id from engine.dependencies where project_id = %s", [t["project_id"]]).fetchall()]
    if dag.would_cycle(edges, str(t["id"]), prereq_ids):
        raise ApiError(422, "cycle", "the dependency would create a cycle")
    conn.execute("delete from engine.dependencies where task_id = %s", [t["id"]])
    for pid in prereq_ids:
        conn.execute("insert into engine.dependencies (project_id, task_id, prerequisite_id) values (%s,%s,%s)", [t["project_id"], t["id"], pid])
    open_ = unmet(conn, t["id"])
    new = must(conn.execute("update engine.tasks set version = version + 1, updated_at = now() where id = %s returning *", [t["id"]]).fetchone())
    if t["state"] == "READY" and open_:
        new = service.transition(conn, new, "BLOCKED", actor, cid, "new unmet prerequisite")
        conn.execute("update engine.tasks set ready_requested = true where id = %s", [t["id"]])
    elif t["state"] == "BLOCKED" and not open_ and t["ready_requested"]:
        new = service.transition(conn, new, "READY", actor, cid, "prerequisites satisfied")
    conn.execute("update engine.tasks set block_reasons = %s where id = %s", [_reasons(open_) if new["state"] == "BLOCKED" else [], t["id"]])
    service.emit(conn, t["project_id"], t["id"], new["version"], "task.dependencies_set", {"prerequisite_ids": prereq_ids}, cid)
    service.audit(conn, actor, "task.dependencies", f"task:{t['id']}", ",".join(prereq_ids) or "none", cid)
    return must(conn.execute("select * from engine.tasks where id = %s", [t["id"]]).fetchone())


def replan(conn: Conn, t: dict[str, Any], actor: str, cid: str | None) -> dict[str, Any]:
    if t["state"] not in ("DRAFT", "WAIT_APPROVAL", "HOLD", "BLOCKED", "READY"):
        raise invalid_transition(t["state"], t["state"])
    if not t.get("spec_revision_id"):
        raise ApiError(422, "validation_failed", "replan applies to tasks created from a specification")
    cur = must(conn.execute("select spec_id from engine.spec_revisions where id = %s", [t["spec_revision_id"]]).fetchone())
    latest = conn.execute("""select id, approval_id from engine.spec_revisions where spec_id = %s and status = 'approved'""",
                          [cur["spec_id"]]).fetchone()
    newest = must(conn.execute("select max(revision) m from engine.spec_revisions where spec_id = %s", [cur["spec_id"]]).fetchone())["m"]
    if not latest or must(conn.execute("select revision from engine.spec_revisions where id = %s", [latest["id"]]).fetchone())["revision"] != newest:
        raise ApiError(422, "spec_not_approved", "the latest specification revision is not approved yet")
    new = must(conn.execute("""update engine.tasks set spec_revision_id = %s, approval_id = %s, version = version + 1, updated_at = now()
                               where id = %s returning *""", [latest["id"], latest["approval_id"], t["id"]]).fetchone())
    service.emit(conn, t["project_id"], t["id"], new["version"], "task.replanned", {"spec_revision_id": str(latest["id"])}, cid)
    return new


def restore_card(conn: Conn, t: dict[str, Any], actor: str, cid: str | None) -> dict[str, Any]:
    """Owner decision on a deleted managed card: project a NEW card; the task itself is untouched (ADR-0012 §10)."""
    if t["card_state"] != "deleted":
        raise conflict("version_conflict", "the task's card is not deleted")
    new = must(conn.execute("""update engine.tasks set card_state = 'ok', planka_card_id = null, version = version + 1, updated_at = now()
                               where id = %s returning *""", [t["id"]]).fetchone())
    service.emit(conn, t["project_id"], t["id"], new["version"], "task.card_restore_requested", {"old_card_id": t["planka_card_id"]}, cid)
    service.audit(conn, actor, "card.restored", f"task:{t['id']}", f"old card {t['planka_card_id']} replaced by a new projection", cid)
    from cc_engine.domain import fleet
    fleet.resolve_key(conn, f"task:{t['id']}:card_deleted", actor, "decision: restore card")
    return new


def card_deleted(conn: Conn, task_id: Any, card_id: str, source: str) -> bool:
    """Planka says the card of a managed task is gone. Never cancels; raises a traceable attention (ADR-0012 §10)."""
    t = conn.execute("select * from engine.tasks where id = %s for update", [task_id]).fetchone()
    if not t or t["planka_card_id"] != card_id:
        return False
    from cc_engine.domain import fleet
    fleet.raise_attention(conn, f"task:{t['id']}:card_deleted", "critical",
                          f"Planka card of task “{t['title'][:80]}” was deleted while the task is {t['state']}; decide: restore the card or cancel the task",
                          project_id=t["project_id"], task_id=t["id"],
                          attempt_id=(conn.execute("""select id from engine.attempts where task_id = %s order by started_at desc nulls last limit 1""",
                                                   [t["id"]]).fetchone() or {}).get("id"))
    if t["card_state"] != "deleted":
        conn.execute("update engine.tasks set card_state = 'deleted', version = version + 1, updated_at = now() where id = %s", [t["id"]])
        service.emit(conn, t["project_id"], t["id"], int(t["version"]) + 1, "task.card_deleted", {"card_id": card_id, "source": source}, None)
        service.audit(conn, f"planka:{source}", "card.deleted", f"task:{t['id']}", f"card {card_id} deleted; task kept {t['state']}", None)
    return True


def graph(conn: Conn, project_id: Any) -> dict[str, Any]:
    tasks = conn.execute("select * from engine.tasks where project_id = %s order by created_at, id", [project_id]).fetchall()
    edges = conn.execute("select task_id, prerequisite_id from engine.dependencies where project_id = %s", [project_id]).fetchall()
    states = {str(t["id"]): t["state"] for t in tasks}
    pairs = [(str(e["task_id"]), str(e["prerequisite_id"])) for e in edges]
    nodes = []
    for t in tasks:
        j = service.task_json(t)
        j["blocked_by"] = [p for (x, p) in pairs if x == str(t["id"]) and states.get(p) != "DONE"] if t["state"] in EDITABLE else []
        nodes.append(j)
    return {"nodes": nodes, "edges": [{"task_id": a, "prerequisite_id": b} for a, b in pairs], "critical_path": dag.critical_path(states, pairs)}
