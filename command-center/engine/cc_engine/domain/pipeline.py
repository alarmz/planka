"""Fake-profile quality pipeline to DONE (SPEC §5, ADR-0012 §5, owner question Q-S3-01).

dev attempt succeeded → REVIEW_QUEUED → review by a different identity → VALIDATION_QUEUED → validation by a third
identity → MERGE_PENDING with a merge Approval bound to that exact review + validation → owner approves → merge adapter.
The only merge adapter in S3 is `no-repo`: a project without a repository binding has nothing to merge, which is recorded
explicitly. A project WITH a repository binding is refused here (S4's Git broker owns that path, G4-008).
"""
from __future__ import annotations

from typing import Any

from psycopg.types.json import Jsonb

from cc_engine.db.conn import Conn, must
from cc_engine.domain import access, service
from cc_engine.domain.canonical import sha256_hex
from cc_engine.domain.errors import ApiError, conflict

MERGE_POLICY = "s3-merge-v1"
EXPECTED = {"review": frozenset({"accept", "changes_requested"}), "validation": frozenset({"pass", "fail"})}


def _dev_attempts(conn: Conn, task_id: Any) -> int:
    return int(must(conn.execute("select count(*) n from engine.attempts where task_id = %s and stage_kind = 'dev'", [task_id]).fetchone())["n"])


def _back_to_dev(conn: Conn, t: dict[str, Any], fclass: str, actor: str, cid: str | None) -> None:
    if _dev_attempts(conn, t["id"]) >= int(t["retry_budget"]):
        from cc_engine.domain import fleet
        fleet.raise_attention(conn, f"task:{t['id']}:retry_budget_exhausted", "warning", f"retry budget exhausted ({fclass})",
                              project_id=t["project_id"], task_id=t["id"])
        service.transition(conn, t, "NEEDS_ATTENTION", actor, cid, fclass)
    else:
        service.transition(conn, t, "READY", actor, cid, fclass)


def merge_digest(conn: Conn, t: dict[str, Any]) -> str:
    stages = conn.execute("""select id, stage_kind, verdict from engine.attempts where task_id = %s and stage_kind in ('review', 'validation')
                             and state = 'succeeded' order by seq""", [t["id"]]).fetchall()
    return sha256_hex({"task": service.task_digest(t), "stages": [[str(s["id"]), s["stage_kind"], s["verdict"]] for s in stages[-2:]]})


def stage_finished(conn: Conn, t: dict[str, Any], att: dict[str, Any], state: str, fclass: str | None, verdict: str | None,
                   actor: str, cid: str | None) -> None:
    if state != "succeeded":
        service.transition(conn, t, "NEEDS_ATTENTION", actor, cid, f"{att['stage_kind']} stage failed: {fclass}")
        return
    if att["stage_kind"] == "review":
        if verdict == "accept":
            service.transition(conn, t, "VALIDATION_QUEUED", actor, cid, "review accepted")
        else:
            _back_to_dev(conn, t, "review_changes_requested", actor, cid)
        return
    if verdict == "fail":
        _back_to_dev(conn, t, "test_failure", actor, cid)
        return
    new = service.transition(conn, t, "MERGE_PENDING", actor, cid, "validation passed")
    a = must(conn.execute("""insert into engine.approvals (project_id, task_id, subject, digest, policy_version)
                             values (%s,%s,%s,%s,%s) returning id""",
                          [t["project_id"], t["id"], f"merge:{t['id']}", merge_digest(conn, new), MERGE_POLICY]).fetchone())
    conn.execute("update engine.tasks set merge_approval_id = %s where id = %s", [a["id"], t["id"]])
    service.emit(conn, t["project_id"], a["id"], 1, "approval.requested", {"task_id": str(t["id"]), "subject": "merge"}, cid)


def decide_merge(conn: Conn, user: dict[str, Any], a: dict[str, Any], key: str, body: dict[str, Any], cid: str) -> dict[str, Any]:
    role = access.require(conn, user, a["project_id"], "viewer", "approval")
    if access.RANK[role] < access.RANK["owner"]:
        raise ApiError(403, "forbidden", "only a project owner can approve a merge")
    digest, prev = service.idempotent(conn, f"approval:{a['id']}", key, body)
    if prev:
        return prev[1]
    if body["expected_version"] != a["version"]:
        raise conflict("version_conflict", "expected_version is stale", current_version=a["version"])
    if a["decision"] != "pending":
        raise conflict("version_conflict", "approval already decided", decision=a["decision"])
    t = service.lock_task(conn, a["task_id"])
    if t["state"] != "MERGE_PENDING" or t["merge_approval_id"] != a["id"]:
        raise conflict("version_conflict", "the task is not waiting for this merge approval", state=t["state"])
    if body["digest"] != a["digest"] or a["digest"] != merge_digest(conn, t):
        raise conflict("digest_mismatch", "the approval no longer matches the reviewed and validated candidate")
    actor = f"user:{user['username']} (role {role})"
    new = must(conn.execute("""update engine.approvals set decision = %s, approver = %s, reason = %s, version = version + 1, decided_at = now()
                               where id = %s returning *""", [body["decision"], actor, body.get("reason"), a["id"]]).fetchone())
    if body["decision"] == "approve":
        p = must(conn.execute("select repo_binding from engine.projects where id = %s", [t["project_id"]]).fetchone())
        if p["repo_binding"]:
            raise conflict("repo_bound", "this project has a repository: merging is the Git broker's job (S4), not the no-repo adapter")
        result = {"repo": "none", "merged": False, "reason": "fake profile: no repository bound", "approval_id": str(a["id"])}
        conn.execute("update engine.tasks set merge_result = %s where id = %s", [Jsonb(result), t["id"]])
        service.transition(conn, t, "DONE", actor, cid, "merge approved (no-repo)")
    else:
        service.transition(conn, t, "NEEDS_ATTENTION", actor, cid, "merge rejected")
    resp = service.approval_json(new)
    service.remember(conn, f"approval:{a['id']}", key, digest, 200, resp)
    service.audit(conn, actor, f"merge.{body['decision']}", f"task:{t['id']}", "no-repo", cid)
    return resp
