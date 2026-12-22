"""GitLab-bound projects (ADR-0018 §4): outbox of Git side effects, CI pipeline state, asynchronous protected merge and revert.

DB transactions here touch only the broker's local mirror and the outbox. Every network call (fetch, push, MR, merge, revert,
pipeline poll) runs in the `gitlab` worker loop with NO database lock held; its outcome is recorded in a new transaction.
"""
from __future__ import annotations

import logging
import re
from pathlib import Path
from typing import Any

from psycopg.types.json import Jsonb

from cc_engine.adapters import git_gitlab, git_local
from cc_engine.db.conn import Conn, must, tx
from cc_engine.domain import ci_log, fleet, repos, service
from cc_engine.domain.errors import conflict

log = logging.getLogger("cc_engine.gitlab")
PROTECTED = (*git_local.PROTECTED, "ci/")   # the sandbox CI entry point: an agent must not make CI pass by editing it
ACTIVE = ("REVIEW_QUEUED", "REVIEWING", "VALIDATION_QUEUED", "VALIDATING", "MERGE_PENDING")
_RANK = {"created": 0, "waiting_for_resource": 1, "preparing": 1, "pending": 2, "scheduled": 2, "manual": 2, "running": 3}
ACTOR = "git-broker"


def client_for(cfg: git_gitlab.GitLabConfig) -> git_gitlab.GitLabClient:
    return git_gitlab.GitLabClient(cfg)


def target(conn: Conn, project_id: Any) -> dict[str, Any]:
    row = repos.target_of_project(conn, project_id)
    if row is None:
        raise conflict("repo_not_ready", "the project is bound to GitLab but to no repo target (Repo 設定)")
    return row


def mirror(root: Path, conn: Conn, project_id: Any) -> Path:
    """ADR-0018 §6 / ADR-0019 §2.5: every project bound to one repo target shares that target's mirror (one fetch per worker
    round). Refs inside are task-scoped (refs/cc/...<task id>...), so projects never collide."""
    r = git_local.repo_path(root, str(target(conn, project_id)["mirror_key"]))
    if not (r / "HEAD").is_file():
        raise conflict("repo_not_ready", "the GitLab mirror of this project is not initialised yet")
    return r


# -- outbox ---------------------------------------------------------------------------------------------------------------
def enqueue(conn: Conn, project_id: Any, task_id: Any, kind: str, op_key: str, payload: dict[str, Any]) -> None:
    conn.execute("""insert into engine.git_ops (op_key, project_id, task_id, kind, payload) values (%s,%s,%s,%s,%s)
                    on conflict (op_key) do nothing""", [op_key, project_id, task_id, kind, Jsonb(payload)])


def enqueue_candidate(conn: Conn, t: dict[str, Any], att: dict[str, Any] | None, head_sha: str, candidate_sha: str) -> str:
    """After the mirror built a candidate: push the agent branch (dev attempts), push the candidate branch, ensure the MR."""
    seq = int(t.get("candidate_seq") or 0) + 1
    ref = f"cc/candidate/{t['id']}/{seq}"
    conn.execute("update engine.tasks set candidate_ref = %s, candidate_seq = %s where id = %s", [ref, seq, t["id"]])
    if att is not None:
        agent_ref = f"agent/{t['id']}/{att['id']}"
        enqueue(conn, t["project_id"], t["id"], "push_agent", f"push_agent:{att['id']}", {"sha": head_sha, "ref": f"refs/heads/{agent_ref}"})
        enqueue(conn, t["project_id"], t["id"], "ensure_mr", f"mr:{att['id']}",
                {"source": agent_ref, "title": f"[CC] {t.get('title') or t['id']}", "body": f"Command Center task `{t['id']}`, attempt `{att['id']}`."})
    enqueue(conn, t["project_id"], t["id"], "push_candidate", f"push_candidate:{t['id']}:{seq}", {"sha": candidate_sha, "ref": f"refs/heads/{ref}"})
    return ref


def ci_status(conn: Conn, t: dict[str, Any]) -> dict[str, Any] | None:
    if not t.get("candidate_sha"):
        return None
    return conn.execute("select * from engine.ci_pipelines where task_id = %s and candidate_sha = %s", [t["id"], t["candidate_sha"]]).fetchone()


def request_merge(conn: Conn, t: dict[str, Any], a: dict[str, Any], actor: str, cid: str) -> None:
    """Owner approved (G4-008): only the exact candidate with a successful pipeline may merge (G4-004). The merge itself is
    queued for the worker (network), which reads it back and runs the post-merge smoke."""
    ci = ci_status(conn, t)
    if ci is None or ci["status"] != "success":
        raise conflict("ci_not_passed", "the candidate's pipeline has not passed; it cannot be merged",
                       candidate_sha=t["candidate_sha"], ci_status=ci["status"] if ci else None)
    enqueue(conn, t["project_id"], t["id"], "merge", f"merge:{a['id']}",
            {"candidate_sha": t["candidate_sha"], "target_sha": t["target_sha"], "tree": t["candidate_tree"], "approval_id": str(a["id"])})
    service.audit(conn, actor, "git.merge_queued", f"task:{t['id']}", t["candidate_sha"], cid)


def merge_queued(conn: Conn, t: dict[str, Any]) -> bool:
    return bool(t.get("merge_approval_id") and conn.execute(
        "select 1 from engine.git_ops where op_key = %s and state = 'pending'", [f"merge:{t['merge_approval_id']}"]).fetchone())


def request_revert(conn: Conn, t: dict[str, Any], actor: str, cid: str) -> dict[str, Any]:
    """G4-010: after a failed post-merge smoke the owner may queue a controlled revert (a new commit on main)."""
    mr = t.get("merge_result") or {}
    if mr.get("repo") != "gitlab" or (mr.get("smoke") or {}).get("status") != "fail":
        raise conflict("revert_not_allowed", "a controlled revert is offered only after a failed post-merge smoke of a GitLab merge")
    key = f"revert:{t['id']}:{mr['merged_sha']}"
    enqueue(conn, t["project_id"], t["id"], "revert", key, {"merged_sha": mr["merged_sha"], "target_before": mr["target_before"]})
    service.audit(conn, actor, "git.revert_queued", f"task:{t['id']}", mr["merged_sha"], cid)
    return {"op_key": key, "state": "queued"}


# -- review (F-S4-W6-02, SPEC §6.2) -------------------------------------------------------------------------------------------
SEVERITIES = frozenset({"critical", "major", "minor", "info"})
_SAFE_PATH = re.compile(r"^(?!/)(?!.*(^|/)\.\.(/|$))[^\x00]{1,300}$")


def review_schema_errors(body: dict[str, Any]) -> list[str]:
    """{candidate_sha, verdict, findings:[severity, path, line, reason, test_gap], evidence_refs}; [] when valid."""
    errs: list[str] = []
    if not isinstance(body.get("candidate_sha"), str) or not re.fullmatch(r"[0-9a-f]{40}", body["candidate_sha"]):
        errs.append("candidate_sha")
    findings = body.get("findings")
    if not isinstance(findings, list):
        return [*errs, "findings"]
    if body.get("verdict") == "changes_requested" and not findings:
        errs.append("changes_requested needs at least one finding")
    for i, f in enumerate(findings):
        if not isinstance(f, dict):
            errs.append(f"findings[{i}]")
            continue
        if f.get("severity") not in SEVERITIES:
            errs.append(f"findings[{i}].severity")
        if not isinstance(f.get("path"), str) or not _SAFE_PATH.match(f["path"]):
            errs.append(f"findings[{i}].path")
        line = f.get("line", "missing")
        if not (line is None or (isinstance(line, int) and not isinstance(line, bool) and line >= 1)):
            errs.append(f"findings[{i}].line")
        if not isinstance(f.get("reason"), str) or not f["reason"].strip():
            errs.append(f"findings[{i}].reason")
        if not isinstance(f.get("test_gap"), bool):
            errs.append(f"findings[{i}].test_gap")
    refs = body.get("evidence_refs", [])
    if not isinstance(refs, list) or not all(isinstance(r, str) for r in refs):
        errs.append("evidence_refs")
    return errs


def enqueue_review_note(conn: Conn, t: dict[str, Any], att: dict[str, Any], agent: dict[str, Any], verdict: str,
                        findings: list[dict[str, Any]], refs: list[str]) -> None:
    """The review is posted on the MR, bound to the exact candidate (G4-002/003: history stays on the MR)."""
    rows = "\n".join(f"| {f.get('severity')} | `{f.get('path')}`{':' + str(f['line']) if f.get('line') else ''} | {f.get('reason')} | "
                      f"{'yes' if f.get('test_gap') else 'no'} |" for f in findings)
    body = (f"**Command Center review — {verdict}**\n\nCandidate `{att['candidate_sha']}` · reviewer agent `{agent['id']}` "
            f"({agent['provider']}) · attempt `{att['id']}`\n\n"
            + (f"| severity | location | reason | test gap |\n|---|---|---|---|\n{rows}\n" if findings else "No findings.\n")
            + (f"\nEvidence: {', '.join(refs)}\n" if refs else ""))
    enqueue(conn, t["project_id"], t["id"], "note", f"note:review:{att['id']}", {"body": body[:60000]})


# -- CI state (webhook + poll) -----------------------------------------------------------------------------------------------
def accept_pipeline(cur: dict[str, Any] | None, pipeline_id: int, status: str) -> bool:
    """G4-009 ordering rule: newer pipeline id wins; within one pipeline, non-final states only move forward and a final
    state never goes back to a non-final one (a replayed or late event is ignored)."""
    if cur is None:
        return True
    old_id, old = int(cur["pipeline_id"]), str(cur["status"])
    if pipeline_id != old_id:
        return pipeline_id > old_id
    final = git_gitlab.FINAL_PIPELINE_STATES
    if status == old or (old in final and status not in final):
        return False
    return status in final or _RANK.get(status, 0) >= _RANK.get(old, 0)


def record_pipeline(conn: Conn, task_id: Any, sha: str, ref: str, pipeline_id: int, status: str, source: str, web_url: str | None) -> bool:
    """Monotonic (G4-009): an older pipeline never overwrites a newer one; a final status never goes back to running."""
    cur = conn.execute("select * from engine.ci_pipelines where task_id = %s and candidate_sha = %s for update", [task_id, sha]).fetchone()
    if not accept_pipeline(cur, pipeline_id, status):
        return False
    conn.execute("""insert into engine.ci_pipelines (task_id, candidate_sha, ref, pipeline_id, status, source, web_url) values (%s,%s,%s,%s,%s,%s,%s)
                    on conflict (task_id, candidate_sha) do update set ref = excluded.ref, pipeline_id = excluded.pipeline_id,
                    status = excluded.status, source = excluded.source, web_url = excluded.web_url, updated_at = now(),
                    failure_job = case when engine.ci_pipelines.pipeline_id = excluded.pipeline_id then engine.ci_pipelines.failure_job end,
                    failure_log = case when engine.ci_pipelines.pipeline_id = excluded.pipeline_id then engine.ci_pipelines.failure_log end,
                    failure_log_tries = case when engine.ci_pipelines.pipeline_id = excluded.pipeline_id
                                        then engine.ci_pipelines.failure_log_tries else 0 end""",
                 [task_id, sha, ref, pipeline_id, status, source, web_url])
    service.audit(conn, ACTOR, "ci.pipeline", f"task:{task_id}", f"{pipeline_id} {status} ({source})", None)
    if status in CI_FAILED:
        ci_gate(conn, task_id)
    return True


CI_FAILED = frozenset({"failed", "canceled"})


def ci_failed(conn: Conn, t: dict[str, Any]) -> bool:
    ci = ci_status(conn, t)
    return bool(ci and ci["status"] in CI_FAILED)


def ci_gate(conn: Conn, task_id: Any) -> None:
    """G4-004: a failed pipeline of the exact candidate waiting in MERGE_PENDING blocks its merge: the pending approval is
    superseded and a human decides (retry = a fix attempt and a new candidate). Earlier stages check it at validation."""
    t = service.lock_task(conn, task_id)
    if t["state"] != "MERGE_PENDING" or not ci_failed(conn, t) or merge_queued(conn, t):
        return
    if t.get("merge_approval_id"):
        conn.execute("""update engine.approvals set decision = 'superseded', version = version + 1, decided_at = now(), approver = %s,
                        reason = 'candidate pipeline failed' where id = %s and decision = 'pending'""", [ACTOR, t["merge_approval_id"]])
    conn.execute("update engine.tasks set merge_approval_id = null where id = %s", [t["id"]])
    fleet.raise_attention(conn, f"task:{t['id']}:ci_failed", "warning", "the candidate's CI pipeline failed: merge blocked; retry builds a fix attempt",
                          project_id=t["project_id"], task_id=t["id"])
    service.transition(conn, t, "NEEDS_ATTENTION", ACTOR, None, "candidate pipeline failed")


def webhook(conn: Conn, event_uuid: str | None, body: dict[str, Any], connection_id: Any) -> dict[str, Any]:
    """`connection_id`: the connection whose webhook secret the request carried (ADR-0019 §2.5)."""
    if event_uuid:
        seen = conn.execute("insert into engine.gitlab_events (event_uuid, kind) values (%s,%s) on conflict do nothing returning event_uuid",
                            [event_uuid[:100], str(body.get("object_kind"))[:40]]).fetchone()
        if seen is None:
            return {"accepted": False, "reason": "duplicate"}
    if body.get("object_kind") != "pipeline":
        return {"accepted": False, "reason": "ignored"}
    attrs = body.get("object_attributes") or {}
    ref, sha, status, pid = str(attrs.get("ref") or ""), str(attrs.get("sha") or ""), str(attrs.get("status") or ""), attrs.get("id")
    gl_project = (body.get("project") or {}).get("id")
    tg = conn.execute("select id from engine.repo_targets where connection_id = %s and gitlab_project_id = %s",
                      [connection_id, gl_project]).fetchone() if isinstance(gl_project, int) else None
    if not isinstance(pid, int) or tg is None:
        return {"accepted": False, "reason": "ignored"}
    t = conn.execute("""select t.id from engine.tasks t join engine.projects p on p.id = t.project_id
                        where p.repo_target_id = %s and t.candidate_ref = %s and t.candidate_sha = %s""", [tg["id"], ref, sha]).fetchone()
    if t is None:   # a pipeline of an older candidate of the task (or none of ours): never applied to the current one
        return {"accepted": False, "reason": "not_current_candidate"}
    changed = record_pipeline(conn, t["id"], sha, ref, pid, status, "webhook", None)
    return {"accepted": changed, "reason": None if changed else "stale"}


# -- worker (network outside transactions) ---------------------------------------------------------------------------------
def work(dsn: str, root: Path) -> None:
    sync_mirrors(dsn, root)
    run_ops(dsn, root)
    poll_ci(dsn)
    collect_ci_logs(dsn)


LOG_TRIES = 5


def collect_ci_logs(dsn: str) -> None:
    """ADR-0027 §7: keep the end of a failed pipeline's job log, so that the next dev attempt can be told why CI failed.
    A few tries per pipeline; a GitLab that cannot be reached is asked again on the next round."""
    with tx(dsn) as conn:
        rows = conn.execute("""select c.task_id, c.candidate_sha, c.pipeline_id, t.project_id from engine.ci_pipelines c
                               join engine.tasks t on t.id = c.task_id join engine.projects p on p.id = t.project_id
                               where p.repo_binding = 'gitlab' and c.status = 'failed' and c.failure_log is null
                               and c.failure_log_tries < %s and c.updated_at > now() - interval '2 days'
                               order by c.updated_at desc limit 10""", [LOG_TRIES]).fetchall()
        targets = {str(r["project_id"]): repos.target_of_project(conn, r["project_id"]) for r in rows}
    for row in rows:
        tg = targets.get(str(row["project_id"]))
        job, log = None, None
        try:
            if tg is not None:
                got = client_for(repos.config_for_row(tg)).failed_job_log(int(row["pipeline_id"]))
                if got:
                    job, log = got["job"][:200], ci_log.clean(got["trace"])
        except (repos.SecretUnavailable, ValueError, git_gitlab.GitLabError):
            pass
        with tx(dsn) as conn:  # updated_at stays: it orders a task's pipelines
            conn.execute("""update engine.ci_pipelines set failure_job = %s, failure_log = %s, failure_log_tries = failure_log_tries + 1
                            where task_id = %s and candidate_sha = %s and pipeline_id = %s and failure_log is null""",
                         [job, log or None, row["task_id"], row["candidate_sha"], row["pipeline_id"]])


def ci_failure(conn: Conn, task_id: Any) -> dict[str, Any] | None:
    """Why the task's newest pipeline failed, when it did and its log is known."""
    c = conn.execute("select * from engine.ci_pipelines where task_id = %s order by updated_at desc limit 1", [task_id]).fetchone()
    if not c or c["status"] != "failed" or not c["failure_log"]:
        return None
    return {"pipeline_id": c["pipeline_id"], "candidate_sha": c["candidate_sha"], "job": c["failure_job"] or "", "log": c["failure_log"]}


def sync_mirrors(dsn: str, root: Path) -> None:
    """One fetch per bound repo target. A target with a missing secret or an unreachable server never stops the others."""
    with tx(dsn) as conn:
        targets = repos.bound_targets(conn)
    for row in targets:
        try:
            git_gitlab.ensure_mirror(root, str(row["mirror_key"]), repos.config_for_row(row))
        except (repos.SecretUnavailable, ValueError, git_local.GitError) as e:
            log.warning("mirror %s not synced: %s", row["mirror_key"], type(e).__name__)


def _claim(dsn: str, limit: int = 20) -> list[dict[str, Any]]:
    with tx(dsn) as conn:
        return list(conn.execute("""
            update engine.git_ops o set tries = tries + 1, next_at = now() + interval '120 seconds', updated_at = now()
            where o.id in (select id from engine.git_ops x where x.state = 'pending' and x.next_at <= now()
                           and not exists (select 1 from engine.git_ops y where y.task_id = x.task_id and y.state <> 'done'
                                           and y.seq < x.seq)
                           order by x.seq limit %s for update skip locked)
            returning o.*""", [limit]).fetchall())


def run_ops(dsn: str, root: Path) -> None:
    for op in _claim(dsn):
        try:
            result = _execute(dsn, root, op)
        except (git_gitlab.TLSRefused, git_local.Rejected, git_local.GitError) as e:
            if retryable(e):
                _retry(dsn, op, str(e))
            else:   # TLS, permission, rejected ref/bundle, a conflict: never retried blindly, a human decides
                _fail(dsn, op, f"{type(e).__name__}: {e}"[:500])
            continue
        if result is not None:
            with tx(dsn) as conn:
                conn.execute("update engine.git_ops set state = 'done', result = %s, last_error = null, updated_at = now() where id = %s",
                             [Jsonb(result), op["id"]])


def retryable(e: Exception) -> bool:
    """Unknown outcome or a transient server state: retry with the same operation key. TLS refusal is never transient."""
    if isinstance(e, git_gitlab.TLSRefused):
        return False
    if isinstance(e, git_gitlab.Unavailable):
        return True
    if isinstance(e, git_gitlab.GitLabError) and e.status is not None:
        return e.status >= 500 or e.status == 429 or (e.status == 400 and "does not exist" in str(e))
    return False


def _retry(dsn: str, op: dict[str, Any], err: str) -> None:
    delay = min(5 * 2 ** min(int(op["tries"]), 6), 300)
    with tx(dsn) as conn:
        conn.execute("update engine.git_ops set next_at = now() + make_interval(secs => %s), last_error = %s, updated_at = now() where id = %s",
                     [delay, err[:500], op["id"]])


def _fail(dsn: str, op: dict[str, Any], err: str) -> None:
    with tx(dsn) as conn:
        conn.execute("update engine.git_ops set state = 'failed', last_error = %s, updated_at = now() where id = %s", [err, op["id"]])
        fleet.raise_attention(conn, f"git_op:{op['op_key']}", "critical", f"Git broker operation {op['kind']} failed and is not retried: {err[:200]}",
                              project_id=op["project_id"], task_id=op["task_id"])
        service.audit(conn, ACTOR, f"git.{op['kind']}_failed", f"task:{op['task_id']}", err[:200], None)


def _execute(dsn: str, root: Path, op: dict[str, Any]) -> dict[str, Any] | None:
    p = op["payload"]
    with tx(dsn) as conn:
        row = target(conn, op["project_id"])
        r = mirror(root, conn, op["project_id"])
    try:
        cfg = repos.config_for_row(row)
    except repos.SecretUnavailable as e:   # an operator fixes the file; the op waits (same key), never runs with other credentials
        raise git_gitlab.Unavailable(str(e)) from None
    if op["kind"] in ("push_agent", "push_candidate"):
        return {"sha": git_gitlab.push(r, cfg, p["sha"], p["ref"])}
    if op["kind"] == "ensure_mr":
        mr, how = client_for(cfg).ensure_mr(p["source"], "main", p["title"], op_key=op["op_key"], body=p.get("body", ""))
        with tx(dsn) as conn:
            conn.execute("update engine.tasks set mr_iid = %s where id = %s", [mr["iid"], op["task_id"]])
            service.audit(conn, ACTOR, "git.mr", f"task:{op['task_id']}", f"!{mr['iid']} {how}", None)
        return {"iid": mr["iid"], "web_url": mr.get("web_url"), "how": how}
    if op["kind"] == "note":
        iid = p.get("mr_iid")
        if iid is None:
            with tx(dsn) as conn:
                mr_row = conn.execute("select mr_iid from engine.tasks where id = %s", [op["task_id"]]).fetchone()
            iid = mr_row["mr_iid"] if mr_row else None
        if iid is None:
            raise git_gitlab.Unavailable("the task has no MR yet")
        return {"id": client_for(cfg).add_note(int(iid), p["body"])["id"], "mr_iid": iid}
    if op["kind"] == "merge":
        return _merge(dsn, r, cfg, op)
    if op["kind"] == "revert":
        return _revert(dsn, r, cfg, op)
    raise git_local.GitError(f"unknown git op {op['kind']}")


def _merge(dsn: str, r: Path, cfg: git_gitlab.GitLabConfig, op: dict[str, Any]) -> dict[str, Any]:
    from cc_engine.domain import gitflow
    p = op["payload"]
    try:
        m = git_gitlab.merge_push(r, cfg, p["candidate_sha"], p["target_sha"], p["tree"])
    except git_local.TargetMoved as e:
        with tx(dsn) as conn:
            t = service.lock_task(conn, op["task_id"])
            a = must(conn.execute("select * from engine.approvals where id = %s", [p["approval_id"]]).fetchone())
            if t["state"] == "MERGE_PENDING" and str(t["merge_approval_id"]) == p["approval_id"]:
                gitflow.retarget(conn, t, a, r, e.current, ACTOR, f"git-op:{op['id']}")
        return {"target_moved": e.current}
    s = git_local.smoke(r, m["target_before"])
    with tx(dsn) as conn:
        t = service.lock_task(conn, op["task_id"])
        result = {"repo": "gitlab", "merged": True, "target_before": m["target_before"], "merged_sha": m["merged_sha"], "tree": m["tree"],
                  "already_merged": m["already_merged"], "smoke": {"status": s["status"], "checks": s["checks"]}, "approval_id": p["approval_id"],
                  "mr_iid": t.get("mr_iid")}
        if t["state"] == "MERGE_PENDING":
            gitflow.record_merge(conn, t, result, ACTOR, f"git-op:{op['id']}")
    return {"merged_sha": m["merged_sha"], "smoke": s["status"]}


def _revert(dsn: str, r: Path, cfg: git_gitlab.GitLabConfig, op: dict[str, Any]) -> dict[str, Any]:
    p = op["payload"]
    cur = git_gitlab.fetch_main(r, cfg)
    try:
        rc = git_local.revert_commit(r, cur, p["merged_sha"], p["target_before"], f"cc: controlled revert of {p['merged_sha'][:12]} (post-merge smoke failed)")
    except git_local.Conflict as e:
        raise git_local.GitError("the revert conflicts with later changes on main: a human resolves it") from e
    try:
        m = git_gitlab.merge_push(r, cfg, rc["sha"], cur, rc["tree"])
    except git_local.TargetMoved as e:
        raise git_gitlab.Unavailable("main moved during the revert; retried on the new main") from e
    with tx(dsn) as conn:
        t = service.lock_task(conn, op["task_id"])
        res = dict(t.get("merge_result") or {})
        res["revert"] = {"sha": m["merged_sha"], "main_before": cur, "tree": rc["tree"]}
        conn.execute("update engine.tasks set merge_result = %s where id = %s", [Jsonb(res), t["id"]])
        service.audit(conn, ACTOR, "git.revert", f"task:{t['id']}", m["merged_sha"], f"git-op:{op['id']}")
        fleet.raise_attention(conn, f"task:{t['id']}:reverted", "info", f"controlled revert {m['merged_sha'][:12]} pushed to main; release stays blocked",
                              project_id=t["project_id"], task_id=t["id"])
    return {"revert_sha": m["merged_sha"]}


def poll_ci(dsn: str) -> None:
    """Reconcile (G4-009): a lost webhook is recovered by polling the current candidate's latest pipeline."""
    with tx(dsn) as conn:
        rows = conn.execute("""select t.id, t.candidate_sha, t.candidate_ref, p.id as project_id from engine.tasks t
                               join engine.projects p on p.id = t.project_id
                               left join engine.ci_pipelines c on c.task_id = t.id and c.candidate_sha = t.candidate_sha
                               where p.repo_binding = 'gitlab' and t.candidate_ref is not null and t.state = any(%s)
                               and (c.status is null or c.status not in ('success', 'failed', 'canceled', 'skipped'))""", [list(ACTIVE)]).fetchall()
        targets = {str(r["project_id"]): repos.target_of_project(conn, r["project_id"]) for r in rows}
    clients: dict[str, git_gitlab.GitLabClient | None] = {}
    for row in rows:
        tg = targets.get(str(row["project_id"]))
        if tg is None:
            continue
        key = str(tg["id"])
        if key not in clients:
            try:
                clients[key] = client_for(repos.config_for_row(tg))
            except (repos.SecretUnavailable, ValueError):
                clients[key] = None
        cl = clients[key]
        if cl is None:
            continue
        pl = cl.latest_pipeline(row["candidate_ref"], row["candidate_sha"])
        if pl is None:
            continue
        with tx(dsn) as conn:
            record_pipeline(conn, row["id"], row["candidate_sha"], row["candidate_ref"], int(pl["id"]), str(pl["status"]), "poll", pl.get("web_url"))
