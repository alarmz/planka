"""ADR-0018 §4: the Engine's GitLab flow end to end against ccs1 (Engine + real runners + fake providers) and ccs4 (GitLab CE
with a real runner). Needs both stacks; ccs1 must have been started while ccs4 was up (scripts/lib.sh adds the overlay).

G4-001 unique MR/branch by the broker; G4-004 CI fail -> fix -> pass, merge refused until the exact candidate passed;
G4-006 target race -> new candidate re-validated and re-run through CI; G4-008 approve -> merge read back -> DONE;
G4-009 duplicate/old webhook never regresses CI state; G4-010 smoke failure -> no DONE, controlled revert."""
from __future__ import annotations

import json
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any

import pytest
from cc_engine.adapters import git_gitlab
from cc_testkit.fleet import command, held_task, register, runner_ctl
from cc_testkit.http import Client
from cc_testkit.stack import Stack, admin, idem


def engine_sql(sql: str, **params: str) -> None:
    """Test-only write into the Engine DB (psql over the container's local socket, values bound as psql variables)."""
    args = [x for k, v in params.items() for x in ("-v", f"{k}={v}")]
    p = subprocess.run(["docker", "exec", "-i", "ccs1-engine-db-1", "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "cc_engine",  # noqa: S603,S607
                        "-d", "cc_engine", *args], input=sql + ";\n", capture_output=True, text=True, timeout=30, check=False)
    assert p.returncode == 0, p.stderr


def wait(fn, pred, timeout: float, what: str):  # type: ignore[no-untyped-def]
    end, last = time.time() + timeout, None
    while time.time() < end:
        last = fn()
        if pred(last):
            return last
        time.sleep(2)
    raise AssertionError(f"timeout: {what}; last={last}")


def task_of(c: Client, tid: str) -> dict[str, Any]:
    out: dict[str, Any] = c.get(f"/api/v1/tasks/{tid}").body
    return out


def git_of(c: Client, tid: str) -> dict[str, Any]:
    r = c.get(f"/api/v1/tasks/{tid}/git")
    assert r.status == 200, (r.status, r.body)
    out: dict[str, Any] = r.body
    return out


def approve(owner: Client, approval_id: str) -> Any:
    a = owner.get(f"/api/v1/approvals/{approval_id}").body
    return owner.post(f"/api/v1/approvals/{approval_id}/decision", {"decision": "approve", "digest": a["digest"], "expected_version": a["version"]},
                      headers={"Idempotency-Key": idem()})


def sandbox_runner(action: str) -> None:
    """Stop/start the sandbox's CI runner: pipelines stay pending while it is stopped (deterministic 'CI not passed yet')."""
    p = subprocess.run(["docker", action, "ccs4-runner-1"], capture_output=True, text=True, timeout=120, check=False)
    assert p.returncode == 0, p.stderr[-500:]


@pytest.fixture(scope="module")
def st() -> Stack:
    return Stack()


@pytest.fixture()
def project(st: Stack, glcfg) -> str:  # type: ignore[no-untyped-def]
    # the sandbox is shared: a test that broke main before its revert must not poison the next (seed re-sync = a new commit)
    required = {"README.md", "ci/run-tests.sh", "docs/RELEASE.md"}
    gl = git_gitlab.GitLabClient(glcfg)
    tree = lambda: {x["path"] for x in gl.request(  # noqa: E731
        "GET", gl._p("/repository/tree"), params={"ref": "main", "recursive": "true", "per_page": 100})}
    if not required <= tree():
        subprocess.run(["bash", "scripts/gitlab-up.sh"], cwd=Path(__file__).resolve().parents[2], check=True, capture_output=True, timeout=900)  # noqa: S603,S607
        assert required <= tree(), "sandbox main restored from the seed"
    pid: str = st.seed_board(f"IT-G4-{uuid.uuid4().hex[:6]}")["project_id"]
    admin("repo-bind", "--project-id", pid, "--kind", "gitlab")
    admin("grant", "--username", st.env["CC_OWNER_USERNAME"], "--project-id", pid, "--role", "owner")
    return pid


class Fleet:
    def __init__(self, tmp: Path, project: str, dev_scenario: str) -> None:
        self.agents = [(register(tmp, "claude-ai01", [project]), dev_scenario, "claude"),
                       (register(tmp, "codex-ai01", [project], capabilities=("review",)), "review_accept", "codex"),
                       (register(tmp, "claude-ai02", [project], capabilities=("validation",)), "validate_pass", "claude")]

    def __enter__(self) -> Fleet:
        for a, scenario, dialect in self.agents:
            runner_ctl("start", "--agent-id", a["agent_id"], "--token-file", str(a["token_file"]), "--scenario", scenario, "--dialect", dialect)
        return self

    def __exit__(self, *exc: object) -> None:
        for a, _, _ in self.agents:
            runner_ctl("stop", "--agent-id", a["agent_id"])


def test_g4_ci_fail_fix_pass_then_merge_read_back(tmp_path: Path, st: Stack, project: str, glcfg) -> None:  # type: ignore[no-untyped-def]
    op, owner = st.engine_as("operator"), st.engine_as("owner")
    gl = git_gitlab.GitLabClient(glcfg)
    tid = held_task(op, project, "G4 CI 失敗→修正→通過")["id"]
    with Fleet(tmp_path, project, "ci_break_once"):
        assert command(op, tid, "ready").status == 200
        # first candidate breaks CI: either validation sees the failed pipeline (back to dev) or MERGE_PENDING does (attention)
        first = wait(lambda: git_of(op, tid), lambda g: g["ci"] is not None and g["ci"]["status"] == "failed", 420, "first pipeline failed")
        bad_candidate = first["candidate_sha"]
        t = wait(lambda: task_of(op, tid), lambda x: x["state"] in ("NEEDS_ATTENTION", "READY", "RUNNING", "REVIEW_QUEUED", "REVIEWING",
                                                                      "VALIDATION_QUEUED", "VALIDATING") and x["candidate_sha"] != bad_candidate
                 or x["state"] == "NEEDS_ATTENTION", 300, "fix path")
        if t["state"] == "NEEDS_ATTENTION":
            assert command(op, tid, "retry").status == 200
        t = wait(lambda: task_of(op, tid), lambda x: x["state"] == "MERGE_PENDING" and x["candidate_sha"] != bad_candidate, 600, "fixed MERGE_PENDING")
    g = wait(lambda: git_of(op, tid), lambda x: x["ci"] is not None and x["ci"]["status"] in git_gitlab.FINAL_PIPELINE_STATES, 420, "fixed pipeline")
    assert g["ci"]["status"] == "success" and g["ci"]["candidate_sha"] == t["candidate_sha"], g["ci"]
    assert g["mr_iid"] and g["candidate_ref"].startswith(f"cc/candidate/{tid}/")
    g = wait(lambda: git_of(op, tid), lambda x: all(o["state"] == "done" for o in x["ops"]), 60, "all broker ops done (the review note is async)")
    # G4-001: one MR per dev attempt, each with its own agent branch; nothing of the agent's ever lands on main by itself
    assert gl.branch_sha(g["candidate_ref"]) == t["candidate_sha"]
    main_before = gl.branch_sha("main")
    r = approve(owner, t["merge_approval_id"])
    assert r.status == 202, (r.status, r.body)
    done = wait(lambda: task_of(op, tid), lambda x: x["state"] in ("DONE", "NEEDS_ATTENTION"), 180, "DONE")
    assert done["state"] == "DONE", done
    mr = done["merge_result"]
    assert mr["repo"] == "gitlab" and mr["merged_sha"] == t["candidate_sha"] and mr["target_before"] == main_before
    assert mr["smoke"]["status"] == "pass"
    assert gl.branch_sha("main") == t["candidate_sha"], "GitLab main is the validated candidate (read back)"


def test_g4_merge_refused_until_the_exact_candidate_passed_ci(tmp_path: Path, st: Stack, project: str) -> None:
    op, owner = st.engine_as("operator"), st.engine_as("owner")
    tid = held_task(op, project, "G4 CI 未通過不可合併")["id"]
    sandbox_runner("stop")
    try:
        with Fleet(tmp_path, project, "success"):
            assert command(op, tid, "ready").status == 200
            t = wait(lambda: task_of(op, tid), lambda x: x["state"] == "MERGE_PENDING", 420, "MERGE_PENDING")
        g = wait(lambda: git_of(op, tid), lambda x: x["ci"] is not None, 120, "pipeline known")
        assert g["ci"]["status"] not in ("success",)
        r = approve(owner, t["merge_approval_id"])
        assert r.status == 409 and r.body.get("code") == "ci_not_passed", (r.status, r.body)
        assert task_of(op, tid)["state"] == "MERGE_PENDING"
    finally:
        sandbox_runner("start")
    wait(lambda: git_of(op, tid), lambda x: x["ci"]["status"] == "success", 420, "pipeline success")
    r = approve(owner, t["merge_approval_id"])
    assert r.status == 202, (r.status, r.body)
    assert wait(lambda: task_of(op, tid), lambda x: x["state"] in ("DONE", "NEEDS_ATTENTION"), 180, "DONE")["state"] == "DONE"


def test_g4_target_race_rebuilds_and_revalidates_the_candidate(tmp_path: Path, st: Stack, project: str) -> None:
    op, owner = st.engine_as("operator"), st.engine_as("owner")
    a = held_task(op, project, "G4 race A")["id"]
    b = held_task(op, project, "G4 race B")["id"]
    with Fleet(tmp_path, project, "success"):
        assert command(op, a, "ready").status == 200 and command(op, b, "ready").status == 200
        for tid in (a, b):
            wait(lambda tid=tid: task_of(op, tid), lambda x: x["state"] == "MERGE_PENDING", 600, f"{tid} MERGE_PENDING")
            wait(lambda tid=tid: git_of(op, tid), lambda x: x["ci"] is not None and x["ci"]["status"] == "success", 420, f"{tid} CI")
        ta, tb = task_of(op, a), task_of(op, b)
        assert tb["target_sha"] == ta["target_sha"]
        assert approve(owner, ta["merge_approval_id"]).status == 202
        assert wait(lambda: task_of(op, a), lambda x: x["state"] in ("DONE", "NEEDS_ATTENTION"), 180, "A DONE")["state"] == "DONE"
        old = tb["candidate_sha"]
        assert approve(owner, tb["merge_approval_id"]).status == 202   # queued; the broker finds main moved
        nb = wait(lambda: task_of(op, b), lambda x: x["candidate_sha"] != old, 180, "B retargeted")
        g = git_of(op, b)
        assert g["candidate_ref"].endswith("/2"), g["candidate_ref"]
        nb = wait(lambda: task_of(op, b), lambda x: x["state"] == "MERGE_PENDING" and x["candidate_sha"] != old, 600, "B re-validated")
        stages = [x["stage_kind"] for x in _attempts(op, b)]
        assert stages.count("review") == 2 and stages.count("validation") == 2, f"new candidate re-reviewed and re-validated: {stages}"
    wait(lambda: git_of(op, b), lambda x: x["ci"] is not None and x["ci"]["candidate_sha"] == nb["candidate_sha"] and x["ci"]["status"] == "success",
         420, "B new candidate CI")
    assert approve(owner, nb["merge_approval_id"]).status == 202
    done = wait(lambda: task_of(op, b), lambda x: x["state"] in ("DONE", "NEEDS_ATTENTION"), 180, "B DONE")
    assert done["state"] == "DONE" and done["merge_result"]["merged_sha"] == nb["candidate_sha"] != old


def test_g4_webhook_duplicates_and_old_events_never_regress(tmp_path: Path, st: Stack, project: str, glenv) -> None:  # type: ignore[no-untyped-def]
    op = st.engine_as("operator")
    tid = held_task(op, project, "G4 webhook")["id"]
    with Fleet(tmp_path, project, "success"):
        assert command(op, tid, "ready").status == 200
        g = wait(lambda: git_of(op, tid), lambda x: x["ci"] is not None and x["ci"]["status"] == "success", 600, "CI success")
    hook = Client(st.env["CC_ENGINE_URL"])
    body = {"object_kind": "pipeline", "project": {"id": int(glenv["CC_GITLAB_PROJECT_ID"])},
            "object_attributes": {"id": g["ci"]["pipeline_id"], "ref": g["candidate_ref"], "sha": g["candidate_sha"], "status": "running"}}
    bad = hook.post("/api/v1/integrations/gitlab/webhook", body, headers={"X-Gitlab-Token": "wrong", "X-Gitlab-Event-UUID": str(uuid.uuid4())})
    assert bad.status == 401
    ev = str(uuid.uuid4())
    r1 = hook.post("/api/v1/integrations/gitlab/webhook", body, headers={"X-Gitlab-Token": glenv["CC_GITLAB_WEBHOOK_TOKEN"], "X-Gitlab-Event-UUID": ev})
    r2 = hook.post("/api/v1/integrations/gitlab/webhook", body, headers={"X-Gitlab-Token": glenv["CC_GITLAB_WEBHOOK_TOKEN"], "X-Gitlab-Event-UUID": ev})
    assert r1.status == 202 and r1.body["accepted"] is False and r1.body["reason"] == "stale"   # final success never goes back to running
    assert r2.status == 202 and r2.body["reason"] == "duplicate"
    older = {**body, "object_attributes": {**body["object_attributes"], "id": g["ci"]["pipeline_id"] - 1, "status": "failed"}}
    r3 = hook.post("/api/v1/integrations/gitlab/webhook", older, headers={"X-Gitlab-Token": glenv["CC_GITLAB_WEBHOOK_TOKEN"],
                                                                          "X-Gitlab-Event-UUID": str(uuid.uuid4())})
    assert r3.status == 202 and r3.body["accepted"] is False
    assert git_of(op, tid)["ci"]["status"] == "success"


def test_g4_post_merge_smoke_failure_blocks_done_and_offers_a_controlled_revert(tmp_path: Path, st: Stack, project: str, glcfg) -> None:  # type: ignore[no-untyped-def]
    op, owner = st.engine_as("operator"), st.engine_as("owner")
    gl = git_gitlab.GitLabClient(glcfg)
    tid = held_task(op, project, "G4 合併後 smoke 失敗")["id"]
    with Fleet(tmp_path, project, "smoke_break_release"):
        assert command(op, tid, "ready").status == 200
        t = wait(lambda: task_of(op, tid), lambda x: x["state"] == "MERGE_PENDING", 600, "MERGE_PENDING")
    wait(lambda: git_of(op, tid), lambda x: x["ci"] is not None and x["ci"]["status"] == "success", 420, "CI success (CI does not cover docs/)")
    assert op.post(f"/api/v1/tasks/{tid}/git/revert", {}).status in (403, 404), "only the owner may revert"
    assert approve(owner, t["merge_approval_id"]).status == 202
    bad = wait(lambda: task_of(op, tid), lambda x: x["state"] in ("DONE", "NEEDS_ATTENTION"), 180, "after merge")
    assert bad["state"] == "NEEDS_ATTENTION" and bad["merge_result"]["smoke"]["status"] == "fail"
    merged = bad["merge_result"]["merged_sha"]
    r = owner.post(f"/api/v1/tasks/{tid}/git/revert", {})
    assert r.status == 202, (r.status, r.body)
    rv = wait(lambda: task_of(op, tid), lambda x: (x["merge_result"] or {}).get("revert"), 180, "revert recorded")["merge_result"]["revert"]
    assert gl.branch_sha("main") == rv["sha"]
    c = gl.commit(rv["sha"])
    assert c is not None and c["parent_ids"][0] == rv["main_before"], "the revert is a new commit on top: history is not rewritten"
    assert merged in [x for x in [rv["main_before"]]] or gl.commit(merged) is not None
    assert task_of(op, tid)["state"] == "NEEDS_ATTENTION", "a revert never declares DONE"


def _attempts(c: Client, tid: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = c.get(f"/api/v1/tasks/{tid}/attempts").body["items"]
    return sorted(out, key=lambda a: a["seq"])


def test_g4_002_no_self_or_same_provider_review_and_the_review_is_bound_on_the_mr(tmp_path: Path, st: Stack, project: str, glcfg) -> None:  # type: ignore[no-untyped-def]
    """G4-002: a Claude dev change is never reviewed by Claude (nor by its own author); a Codex reviewer reviews the exact candidate,
    and the verdict lands on the MR bound to that candidate."""
    op = st.engine_as("operator")
    gl = git_gitlab.GitLabClient(glcfg)
    dev = register(tmp_path, "claude-ai01", [project], capabilities=("dev", "review"))   # the author may review: never its own task
    same = register(tmp_path, "claude-ai02", [project], capabilities=("review",))
    codex = register(tmp_path, "codex-ai01", [project], capabilities=("review",))
    tid = held_task(op, project, "G4-002 跨 agent review")["id"]
    started: list[str] = []
    try:
        for a, scen, dia in ((dev, "success", "claude"), (same, "review_accept", "claude")):
            runner_ctl("start", "--agent-id", a["agent_id"], "--token-file", str(a["token_file"]), "--scenario", scen, "--dialect", dia)
            started.append(a["agent_id"])
        assert command(op, tid, "ready").status == 200
        wait(lambda: task_of(op, tid), lambda x: x["state"] == "REVIEW_QUEUED", 300, "REVIEW_QUEUED")
        time.sleep(20)   # two Claude reviewers are online and idle: neither may take the review
        assert task_of(op, tid)["state"] == "REVIEW_QUEUED"
        assert [a["stage_kind"] for a in _attempts(op, tid)] == ["dev"]
        runner_ctl("start", "--agent-id", codex["agent_id"], "--token-file", str(codex["token_file"]), "--scenario", "review_accept", "--dialect", "codex")
        started.append(codex["agent_id"])
        t = wait(lambda: task_of(op, tid), lambda x: x["state"] == "VALIDATION_QUEUED", 180, "reviewed by codex")
    finally:
        for a in started:
            runner_ctl("stop", "--agent-id", a)
    rev = [a for a in _attempts(op, tid) if a["stage_kind"] == "review"]
    assert len(rev) == 1 and rev[0]["agent_id"] == codex["agent_id"] and rev[0]["state"] == "succeeded"
    g = wait(lambda: git_of(op, tid), lambda x: any(o["kind"] == "note" and o["state"] == "done" for o in x["ops"]), 120, "note posted")
    notes = [n["body"] for n in gl.notes(g["mr_iid"]) if "Command Center review" in n["body"]]
    assert len(notes) == 1 and "accept" in notes[0] and t["candidate_sha"] in notes[0] and codex["agent_id"] in notes[0]


def test_g4_review_without_the_spec_schema_never_counts(tmp_path: Path, st: Stack, project: str) -> None:
    op = st.engine_as("operator")
    dev = register(tmp_path, "claude-ai01", [project])
    rv = register(tmp_path, "codex-ai01", [project], capabilities=("review",))
    tid = held_task(op, project, "G4 review schema")["id"]
    try:
        runner_ctl("start", "--agent-id", dev["agent_id"], "--token-file", str(dev["token_file"]), "--scenario", "success", "--dialect", "claude")
        runner_ctl("start", "--agent-id", rv["agent_id"], "--token-file", str(rv["token_file"]), "--scenario", "review_bad_schema", "--dialect", "codex")
        assert command(op, tid, "ready").status == 200
        wait(lambda: _attempts(op, tid), lambda xs: any(a["stage_kind"] == "review" and a["state"] == "failed" for a in xs), 300, "review refused")
    finally:
        for a in (dev, rv):
            runner_ctl("stop", "--agent-id", a["agent_id"])
    first = next(a for a in _attempts(op, tid) if a["stage_kind"] == "review")
    assert first["failure_class"] == "evidence_missing"
    assert task_of(op, tid)["state"] not in ("VALIDATION_QUEUED", "VALIDATING", "MERGE_PENDING", "DONE", "READY")


def test_g4_003_review_fail_fix_pass_keeps_history_and_only_the_new_candidate_counts(tmp_path: Path, st: Stack, project: str, glcfg) -> None:  # type: ignore[no-untyped-def]
    op, owner = st.engine_as("operator"), st.engine_as("owner")
    gl = git_gitlab.GitLabClient(glcfg)
    agents = [(register(tmp_path, "claude-ai01", [project]), "success", "claude"),
              (register(tmp_path, "codex-ai01", [project], capabilities=("review",)), "review_changes_once", "codex"),
              (register(tmp_path, "claude-ai02", [project], capabilities=("validation",)), "validate_pass", "claude")]
    tid = held_task(op, project, "G4-003 review 退回→修正→通過", retry_budget=3)["id"]
    try:
        for a, scen, dia in agents:
            runner_ctl("start", "--agent-id", a["agent_id"], "--token-file", str(a["token_file"]), "--scenario", scen, "--dialect", dia)
        assert command(op, tid, "ready").status == 200
        t = wait(lambda: task_of(op, tid), lambda x: x["state"] in ("MERGE_PENDING", "NEEDS_ATTENTION"), 600, "MERGE_PENDING")
    finally:
        for a, _, _ in agents:
            runner_ctl("stop", "--agent-id", a["agent_id"])
    assert t["state"] == "MERGE_PENDING", t
    atts = _attempts(op, tid)
    assert [(a["stage_kind"], a["state"]) for a in atts if a["stage_kind"] != "validation"] == \
        [("dev", "succeeded"), ("review", "succeeded"), ("dev", "succeeded"), ("review", "succeeded")], atts
    ops = wait(lambda: git_of(op, tid), lambda x: sum(o["kind"] == "note" and o["state"] == "done" for o in x["ops"]) == 2, 120, "2 notes")["ops"]
    mrs = [o["result"]["iid"] for o in ops if o["kind"] == "ensure_mr"]
    assert len(mrs) == 2 and mrs[0] != mrs[1], "each dev attempt has its own branch and MR; the first one stays as history"
    first = [n["body"] for n in gl.notes(mrs[0]) if "Command Center review" in n["body"]]
    second = [n["body"] for n in gl.notes(mrs[1]) if "Command Center review" in n["body"]]
    assert len(first) == 1 and "changes_requested" in first[0] and "the change has no test" in first[0]
    assert len(second) == 1 and "accept" in second[0] and t["candidate_sha"] in second[0]
    assert t["candidate_sha"] not in first[0], "the old review named the old candidate"
    appr = owner.get(f"/api/v1/approvals/{t['merge_approval_id']}").body
    assert appr["decision"] == "pending"   # bound to the latest review of the new candidate (merge digest)


def test_g4_a_merge_the_broker_is_still_running_is_not_reported_as_unrecorded(tmp_path: Path, st: Stack, project: str, glcfg) -> None:  # type: ignore[no-untyped-def]
    """Race seen in the G4 dev run: between the broker's push to main and its record, the sweeper (every 2 s) saw "main holds the
    candidate, task still MERGE_PENDING" and raised merge_unrecorded (meant for a lost DB commit, not for a merge in flight)."""
    from cc_engine.adapters import git_local
    op, owner = st.engine_as("operator"), st.engine_as("owner")
    tid = held_task(op, project, "G4 merge 進行中不是 unrecorded")["id"]
    with Fleet(tmp_path, project, "success"):
        assert command(op, tid, "ready").status == 200
        t = wait(lambda: task_of(op, tid), lambda x: x["state"] == "MERGE_PENDING", 600, "MERGE_PENDING")
    g = wait(lambda: git_of(op, tid), lambda x: x["ci"] is not None and x["ci"]["status"] == "success", 420, "CI success")
    # the merge op exists but the worker has not finished it (held back), and the broker's push already landed on main
    payload = {"candidate_sha": t["candidate_sha"], "target_sha": t["target_sha"], "tree": t["candidate_tree"], "approval_id": t["merge_approval_id"]}
    op_key = f"merge:{t['merge_approval_id']}"
    engine_sql("insert into engine.git_ops (op_key, project_id, task_id, kind, payload, next_at) "
               "values (:'k', :'p'::uuid, :'t'::uuid, 'merge', :'j'::jsonb, now() + interval '1 hour')",
               k=op_key, p=project, t=tid, j=json.dumps(payload))
    r = git_gitlab.ensure_mirror(tmp_path / "git", "race", glcfg)
    git_gitlab._rgit(r, glcfg, "fetch", "-q", "--no-tags", glcfg.remote, f"+refs/heads/{g['candidate_ref']}:refs/heads/cand")
    m = git_gitlab.merge_push(r, glcfg, t["candidate_sha"], t["target_sha"], t["candidate_tree"])
    assert m["merged_sha"] == t["candidate_sha"] and git_local.head(r) == t["candidate_sha"]
    time.sleep(12)   # several sweeper rounds + a mirror sync
    key = f"task:{tid}:merge_unrecorded"
    raised = [a for a in owner.get("/api/v1/attentions").body["items"] if a["dedup_key"] == key and a.get("state") != "resolved"]
    assert not raised, f"a merge the broker is still running must not be reported as unrecorded: {raised}"
    # the broker then finishes: already merged, read back, DONE
    engine_sql("update engine.git_ops set next_at = now() where op_key = :'k'", k=op_key)
    done = wait(lambda: task_of(op, tid), lambda x: x["state"] in ("DONE", "NEEDS_ATTENTION"), 120, "DONE")
    assert done["state"] == "DONE" and done["merge_result"]["already_merged"] is True, done
