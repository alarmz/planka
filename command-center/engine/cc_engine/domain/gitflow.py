"""Git side of the task pipeline (ADR-0013 §1, SPEC §5/§7): ties the local Git broker to attempts, tasks and merge approvals.

A project with `repo_binding = 'local'` has a bare repo the Engine alone writes. Dev attempts work from `main` and hand back a
bundle; the broker verifies it and builds the candidate; review/validation must name that exact candidate; the owner's
approval merges it by compare-and-swap, reads it back and runs the post-merge smoke. Only then is the task DONE.
Projects without a repository never get a candidate, so they never reach review, MERGE_PENDING or DONE.
"""
from __future__ import annotations

import base64
import hashlib
import os
from pathlib import Path
from typing import Any

from psycopg.types.json import Jsonb

from cc_engine.adapters import git_local
from cc_engine.db.conn import Conn, must
from cc_engine.domain import fleet, gitlab_flow, service
from cc_engine.domain.errors import conflict

NO_REPO = "s1-fake/no-repo"


def git_root() -> Path:
    return Path(os.environ.get("CC_GIT_ROOT", "/data/git"))


def _lock(conn: Conn, project_id: Any) -> None:
    """One broker operation per project repository at a time (transaction-scoped)."""
    conn.execute("select pg_advisory_xact_lock(hashtextextended('cc-git:' || %s::text, 0))", [str(project_id)])


def binding(conn: Conn, project_id: Any) -> str | None:
    p = conn.execute("select repo_binding from engine.projects where id = %s", [project_id]).fetchone()
    return p["repo_binding"] if p else None


def bound(conn: Conn, project_id: Any) -> bool:
    return binding(conn, project_id) in ("local", "gitlab")


def is_gitlab(conn: Conn, project_id: Any) -> bool:
    return binding(conn, project_id) == "gitlab"


def repo(project_id: Any, conn: Conn | None = None) -> Path:
    """The broker's repository of the project: its own bare repo (local) or its mirror of GitLab (ADR-0018 §4)."""
    if conn is not None and is_gitlab(conn, project_id):
        return gitlab_flow.mirror(git_root(), project_id)
    return git_local.ensure_repo(git_root(), str(project_id))


def pin_attempt(conn: Conn, att: dict[str, Any], t: dict[str, Any]) -> dict[str, Any]:
    """Fix what an attempt works on when its lease is delivered: dev = current main, review/validation = the candidate."""
    if not bound(conn, t["project_id"]):
        return att
    if att["stage_kind"] == "dev" and not att.get("base_sha"):
        _lock(conn, t["project_id"])
        base = git_local.head(repo(t["project_id"], conn))
        att = must(conn.execute("update engine.attempts set base_sha = %s where id = %s returning *", [base, att["id"]]).fetchone())
    elif att["stage_kind"] in ("review", "validation") and not att.get("candidate_sha"):
        att = must(conn.execute("update engine.attempts set candidate_sha = %s, base_sha = %s where id = %s returning *",
                                [t["candidate_sha"], t["target_sha"], att["id"]]).fetchone())
    return att


def envelope_fields(conn: Conn, att: dict[str, Any], t: dict[str, Any]) -> dict[str, Any]:
    if not bound(conn, t["project_id"]):
        return {"allowed_repo": NO_REPO}
    where = f"gitlab/{gitlab_flow.config().project_path}" if is_gitlab(conn, t["project_id"]) else f"local/{t['project_id']}"
    f: dict[str, Any] = {"allowed_repo": where, "base_sha": att.get("base_sha")}
    if att["stage_kind"] != "dev":
        f["candidate_sha"] = att.get("candidate_sha")
    return f


def source(conn: Conn, att: dict[str, Any], t: dict[str, Any]) -> dict[str, Any]:
    """The read-only source of an attempt (SPEC §7: provided by the broker at the approved SHA, no credential)."""
    if not bound(conn, t["project_id"]):
        raise conflict("no_repository", "this project has no repository")
    _lock(conn, t["project_id"])
    r = repo(t["project_id"], conn)
    if att["stage_kind"] == "dev":
        sha, ref = att["base_sha"], "refs/heads/main"
    else:
        sha, ref = att["candidate_sha"], f"refs/cc/candidates/{t['id']}"
    if not sha:
        raise conflict("version_conflict", "the attempt has no pinned commit yet")
    data = git_local.source_bundle(r, ref)
    return {"sha": sha, "bundle_b64": base64.b64encode(data).decode(), "bundle_sha256": hashlib.sha256(data).hexdigest()}


def dev_result(conn: Conn, t: dict[str, Any], att: dict[str, Any], body: dict[str, Any], actor: str, cid: str | None) -> str | None:
    """A succeeded dev attempt of a repo-bound task: verify its bundle, build the candidate. Returns a failure class or None."""
    if not body.get("bundle_b64"):
        return "no_changes"
    _lock(conn, t["project_id"])
    gl = is_gitlab(conn, t["project_id"])
    r = repo(t["project_id"], conn)
    try:
        data = git_local.b64decode_bounded(body["bundle_b64"], git_local.MAX_BUNDLE_BYTES)
        git_local.import_bundle(r, task_id=str(t["id"]), attempt_id=str(att["id"]), data=data, sha256=str(body.get("bundle_sha256") or ""),
                                base_sha=str(att.get("base_sha") or ""), head_sha=str(body.get("head_sha") or ""),
                                protected=gitlab_flow.PROTECTED if gl else git_local.PROTECTED)
        c = git_local.make_candidate(r, str(t["id"]), body["head_sha"])
    except git_local.Rejected as e:
        service.audit(conn, actor, "git.rejected", f"attempt:{att['id']}", e.reason, cid)
        return "git_rejected"
    except git_local.Conflict:
        return "git_conflict"
    conn.execute("update engine.attempts set head_sha = %s, candidate_sha = %s where id = %s", [body["head_sha"], c["candidate_sha"], att["id"]])
    conn.execute("""update engine.tasks set candidate_sha = %s, target_sha = %s, candidate_tree = %s, candidate_head_sha = %s where id = %s""",
                 [c["candidate_sha"], c["target_sha"], c["tree"], body["head_sha"], t["id"]])
    if gl:   # ADR-0018 §4: the pushes and the MR are outbox operations, executed by the gitlab worker (no network here)
        gitlab_flow.enqueue_candidate(conn, t, att, body["head_sha"], c["candidate_sha"])
    service.audit(conn, actor, "git.candidate", f"task:{t['id']}", c["candidate_sha"], cid)
    return None


def attention_for(conn: Conn, t: dict[str, Any], att: dict[str, Any], fclass: str) -> None:
    text = {"git_conflict": "the change conflicts with main: it needs an independent fix (SPEC §5.2)",
            "git_rejected": "the Git broker rejected the change (digest, ancestry, size or protected path)",
            "no_changes": "the dev attempt succeeded without any change to merge"}[fclass]
    fleet.raise_attention(conn, f"task:{t['id']}:{fclass}", "warning", text, project_id=t["project_id"], task_id=t["id"], attempt_id=att["id"])


def stage_checked_candidate(conn: Conn, t: dict[str, Any], att: dict[str, Any], body: dict[str, Any]) -> bool:
    """Review/validation of a repo-bound task count only for the exact candidate, checked in an untouched workspace."""
    if not bound(conn, t["project_id"]):
        return True
    return bool(att.get("candidate_sha")) and body.get("candidate_sha") == att["candidate_sha"] and body.get("workspace_untouched") is True


def merged_unrecorded(conn: Conn, t: dict[str, Any]) -> bool:
    """Review E7: git main already holds this MERGE_PENDING task's candidate, but the Engine never recorded the merge (the
    process or its DB transaction died between the compare-and-swap and COMMIT)."""
    if t["state"] != "MERGE_PENDING" or not t.get("candidate_sha") or not bound(conn, t["project_id"]):
        return False
    try:
        return git_local.contains(repo(t["project_id"], conn), t["candidate_sha"])
    except (git_local.GitError, ValueError, OSError):
        return False


def refuse_if_merged(conn: Conn, t: dict[str, Any], what: str) -> None:
    if gitlab_flow.merge_queued(conn, t):   # the broker may be pushing it right now (ADR-0018 §4)
        raise conflict("merge_in_progress", f"the approved merge is being applied by the Git broker; {what} is refused")
    if merged_unrecorded(conn, t):
        raise conflict("already_merged", f"main already holds this candidate; {what} is refused — approve the merge again to record it",
                       candidate_sha=t["candidate_sha"])


def reconcile_merges(conn: Conn, cid: str | None = None) -> int:
    """Sweeper: raise one critical attention per MERGE_PENDING task whose candidate git already merged (E7)."""
    n = 0
    for t in conn.execute("select * from engine.tasks where state = 'MERGE_PENDING' and candidate_sha is not null").fetchall():
        key = f"task:{t['id']}:merge_unrecorded"
        if conn.execute("select 1 from engine.attentions where dedup_key = %s and state <> 'resolved'", [key]).fetchone():
            continue
        if gitlab_flow.merge_queued(conn, t):   # the broker is merging right now (pushed, not yet recorded): not a lost commit
            continue
        if merged_unrecorded(conn, t):
            fleet.raise_attention(conn, key, "critical", "git main already holds the candidate but the merge was never recorded: "
                                  "the owner approves the merge again to record it (cancel and reject are refused)",
                                  project_id=t["project_id"], task_id=t["id"])
            n += 1
    return n


def merge_binding(t: dict[str, Any]) -> list[Any]:
    return [t.get("candidate_sha"), t.get("target_sha"), t.get("candidate_tree")]


def merge(conn: Conn, t: dict[str, Any], a: dict[str, Any], actor: str, cid: str) -> tuple[int, dict[str, Any] | None]:
    """Owner approved: merge the validated candidate (SPEC §5 DONE, §7). Returns (status, error body) for refusals that
    must still COMMIT their state change (target moved -> re-validation); (200, None) when the task left MERGE_PENDING."""
    if not bound(conn, t["project_id"]) or not t.get("candidate_sha"):
        raise conflict("no_repository", "DONE needs a protected merge of a validated candidate; this project has no repository")
    _lock(conn, t["project_id"])
    if is_gitlab(conn, t["project_id"]):   # ADR-0018 §4: CI must have passed; the merge runs in the gitlab worker
        gitlab_flow.request_merge(conn, t, a, actor, cid)
        return 202, None
    r = repo(t["project_id"], conn)
    try:
        m = git_local.merge(r, t["candidate_sha"], t["target_sha"], t["candidate_tree"])
    except git_local.TargetMoved as e:
        return retarget(conn, t, a, r, e.current, actor, cid)
    s = git_local.smoke(r, m["target_before"])
    result = {"repo": "local", "merged": True, "target_before": m["target_before"], "merged_sha": m["merged_sha"], "tree": m["tree"],
              "already_merged": m["already_merged"], "smoke": {"status": s["status"], "checks": s["checks"]}, "approval_id": str(a["id"])}
    record_merge(conn, t, result, actor, cid)
    return 200, None


def record_merge(conn: Conn, t: dict[str, Any], result: dict[str, Any], actor: str, cid: str | None) -> None:
    """The merge is on main and read back: record it, then DONE (smoke pass) or release blocked (smoke fail)."""
    m, s = result, result["smoke"]
    conn.execute("update engine.tasks set merge_result = %s where id = %s", [Jsonb(result), t["id"]])
    fleet.resolve_key(conn, f"task:{t['id']}:merge_unrecorded", actor, "merge recorded")
    service.audit(conn, actor, "git.merge", f"task:{t['id']}", f"{m['merged_sha']} smoke={s['status']} ({result['repo']})", cid)
    if s["status"] == "pass":
        service.transition(conn, t, "DONE", actor, cid, f"merged {m['merged_sha'][:12]}, post-merge smoke pass")
    else:
        fleet.raise_attention(conn, f"task:{t['id']}:post_merge_smoke_failed", "critical",
                              "post-merge smoke failed: release blocked; history is not rewritten, a controlled revert is a human decision",
                              project_id=t["project_id"], task_id=t["id"])
        service.transition(conn, t, "NEEDS_ATTENTION", actor, cid, "post-merge smoke failed")


def retarget(conn: Conn, t: dict[str, Any], a: dict[str, Any], r: Path, current: str, actor: str, cid: str) -> tuple[int, dict[str, Any]]:
    """main moved since validation: the old candidate is never merged. Build a new one and validate it again."""
    conn.execute("update engine.approvals set decision = 'superseded', version = version + 1, decided_at = now(), approver = %s, "
                 "reason = 'target moved before the merge' where id = %s", [actor, a["id"]])
    try:
        c = git_local.make_candidate(r, str(t["id"]), t["candidate_head_sha"])
    except git_local.Conflict:
        fleet.raise_attention(conn, f"task:{t['id']}:git_conflict", "warning", "main moved and the change now conflicts: it needs an independent fix",
                              project_id=t["project_id"], task_id=t["id"])
        service.transition(conn, t, "NEEDS_ATTENTION", actor, cid, "target moved: conflict")
        return 409, {"code": "target_moved", "message": "main moved and the change now conflicts", "details": {"state": "NEEDS_ATTENTION"}}
    conn.execute("""update engine.tasks set candidate_sha = %s, target_sha = %s, candidate_tree = %s, merge_approval_id = null where id = %s""",
                 [c["candidate_sha"], c["target_sha"], c["tree"], t["id"]])
    if is_gitlab(conn, t["project_id"]):
        # ADR-0018 §6: the new candidate gets its own branch and pipeline, and is reviewed AND validated again (G4-006): the old
        # review is bound to the old candidate (SPEC §5 table). Local (S3) projects keep ADR-0013's re-validation.
        gitlab_flow.enqueue_candidate(conn, t, None, t["candidate_head_sha"], c["candidate_sha"])
        service.transition(conn, t, "REVIEW_QUEUED", actor, cid, f"target moved to {current[:12]}: new candidate must be reviewed and validated")
        return 409, {"code": "target_moved", "message": "main moved: a new candidate was built and must be reviewed and validated again",
                     "details": {"state": "REVIEW_QUEUED", "candidate_sha": c["candidate_sha"]}}
    service.transition(conn, t, "VALIDATION_QUEUED", actor, cid, f"target moved to {current[:12]}: new candidate must be validated")
    return 409, {"code": "target_moved", "message": "main moved: a new candidate was built and must be validated again",
                 "details": {"state": "VALIDATION_QUEUED", "candidate_sha": c["candidate_sha"]}}

