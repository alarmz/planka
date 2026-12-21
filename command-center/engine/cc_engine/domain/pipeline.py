"""Quality pipeline to DONE (SPEC §5, ADR-0012 §5, ADR-0013 §1).

dev attempt succeeded and the broker built a candidate → REVIEW_QUEUED → review of that candidate by a different identity →
VALIDATION_QUEUED → validation by a third identity → MERGE_PENDING with a merge Approval bound to the exact candidate, target
and tree plus that review + validation → owner approves → protected merge (compare-and-swap, read back) + post-merge smoke →
DONE. A project without a repository has no candidate and never gets here (SPEC §5: DONE needs a protected merge).
"""
from __future__ import annotations

from typing import Any

from cc_engine.db.conn import Conn, must
from cc_engine.domain import access, gitflow, service
from cc_engine.domain.canonical import sha256_hex
from cc_engine.domain.errors import ApiError, conflict

MERGE_POLICY = "s3-merge-v2"  # v2: bound to candidate/target/tree, real merge (ADR-0013)
EXPECTED = {"review": frozenset({"accept", "changes_requested"}), "validation": frozenset({"pass", "fail"})}


def dev_attempts(conn: Conn, task_id: Any) -> int:
    return int(must(conn.execute("""select count(*) n from engine.attempts
                                    where task_id = %s and stage_kind = 'dev' and state <> 'needs_input'""", [task_id]).fetchone())["n"])


def _back_to_dev(conn: Conn, t: dict[str, Any], fclass: str, actor: str, cid: str | None) -> None:
    if dev_attempts(conn, t["id"]) >= int(t["retry_budget"]):
        from cc_engine.domain import fleet
        fleet.raise_attention(conn, f"task:{t['id']}:retry_budget_exhausted", "warning", f"retry budget exhausted ({fclass})",
                              project_id=t["project_id"], task_id=t["id"])
        service.transition(conn, t, "NEEDS_ATTENTION", actor, cid, fclass)
    else:
        service.transition(conn, t, "READY", actor, cid, fclass)


def merge_digest(conn: Conn, t: dict[str, Any]) -> str:
    stages = conn.execute("""select id, stage_kind, verdict from engine.attempts where task_id = %s and stage_kind in ('review', 'validation')
                             and state = 'succeeded' order by seq""", [t["id"]]).fetchall()
    latest = {s["stage_kind"]: s for s in stages}  # the latest review AND the latest validation (also after a re-validation)
    return sha256_hex({"task": service.task_digest(t), "candidate": gitflow.merge_binding(t),
                       "stages": [[str(s["id"]), s["stage_kind"], s["verdict"]] for s in (latest.get("review"), latest.get("validation")) if s]})


def stage_finished(conn: Conn, t: dict[str, Any], att: dict[str, Any], state: str, fclass: str | None, verdict: str | None,
                   actor: str, cid: str | None) -> None:
    if state != "succeeded":  # infra: retry in this stage's queue (max 2); otherwise a human decides (ADR-0015 §9)
        from cc_engine.domain import fleet
        fleet.after_stage_failure(conn, t, att, fclass, actor, cid)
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
    if gitflow.is_gitlab(conn, t["project_id"]):   # ADR-0018 §4 (G4-004): a failed candidate pipeline is a test failure too
        from cc_engine.domain import gitlab_flow
        if gitlab_flow.ci_failed(conn, t):
            _back_to_dev(conn, t, "ci_failure", actor, cid)
            return
    new = service.transition(conn, t, "MERGE_PENDING", actor, cid, "validation passed")
    a = must(conn.execute("""insert into engine.approvals (project_id, task_id, subject, digest, policy_version)
                             values (%s,%s,%s,%s,%s) returning id""",
                          [t["project_id"], t["id"], f"merge:{t['id']}", merge_digest(conn, new), MERGE_POLICY]).fetchone())
    conn.execute("update engine.tasks set merge_approval_id = %s where id = %s", [a["id"], t["id"]])
    service.emit(conn, t["project_id"], a["id"], 1, "approval.requested", {"task_id": str(t["id"]), "subject": "merge"}, cid)


def decide_merge(conn: Conn, user: dict[str, Any], a: dict[str, Any], key: str, body: dict[str, Any], cid: str) -> tuple[int, dict[str, Any]]:
    """(status, body). A 409 `target_moved` is returned, not raised: its state change (re-validation) must be committed."""
    role = access.require(conn, user, a["project_id"], "viewer", "approval")
    if access.RANK[role] < access.RANK["owner"]:
        raise ApiError(403, "forbidden", "only a project owner can approve a merge")
    digest, prev = service.idempotent(conn, f"approval:{a['id']}", key, body)
    if prev:
        return prev[0], prev[1]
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
    status = 200
    if body["decision"] != "approve":
        gitflow.refuse_if_merged(conn, t, "reject")
    if body["decision"] == "approve":
        status, err = gitflow.merge(conn, t, a, actor, cid)  # 409 no_repository raised; 202 = GitLab merge queued (ADR-0018)
        if err is not None:  # target moved: approval superseded, new candidate queued for validation (committed)
            service.remember(conn, f"approval:{a['id']}", key, digest, status, err)
            service.audit(conn, actor, "merge.approve", f"task:{t['id']}", err["code"], cid)
            return status, err
    new = must(conn.execute("""update engine.approvals set decision = %s, approver = %s, reason = %s, version = version + 1, decided_at = now()
                               where id = %s returning *""", [body["decision"], actor, body.get("reason"), a["id"]]).fetchone())
    if body["decision"] != "approve":
        service.transition(conn, t, "NEEDS_ATTENTION", actor, cid, "merge rejected")
    resp = service.approval_json(new)
    service.remember(conn, f"approval:{a['id']}", key, digest, status, resp)
    service.audit(conn, actor, f"merge.{body['decision']}", f"task:{t['id']}", "queued" if status == 202 else "local", cid)
    return status, resp
