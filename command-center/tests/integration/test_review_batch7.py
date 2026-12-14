"""Internal S3 review E7: git main moved to the candidate but the Engine's DB commit was lost (crash between update-ref and
COMMIT). The task must not be canceled or rejected as if nothing merged; the inconsistency is raised; approving again records it."""
from __future__ import annotations

import subprocess
import uuid

from cc_testkit.fleet import approve_as_owner, command, held_task, register, runner_ctl
from cc_testkit.stack import ROOT, Stack, admin, run_script

from .test_review_batch1 import task_of, wait


def git_inspect(project: str, *args: str) -> str:
    p = run_script("git-inspect.sh", project, *args)
    assert p.returncode == 0, p.stderr
    return p.stdout.strip()


def simulate_lost_db_commit(st: Stack, project: str, candidate: str, target: str) -> None:
    """Test-only write: do exactly what the broker's CAS does, without the Engine transaction that would record it."""
    env = f"{ROOT}/.state/s1.env"
    p = subprocess.run(["docker", "compose", "-f", f"{ROOT}/deploy/s1/compose.yml", "--env-file", env, "exec", "-T",  # noqa: S603,S607
                        "-e", "GIT_CONFIG_NOSYSTEM=1", "-e", "GIT_CONFIG_GLOBAL=/dev/null", "-e", "HOME=/tmp", "engine",
                        "git", "-C", f"/data/git/{project}.git", "update-ref", "refs/heads/main", candidate, target],
                       capture_output=True, text=True, timeout=60, check=False)
    assert p.returncode == 0, p.stderr


def test_E7_a_merge_git_recorded_but_the_db_lost_is_not_canceled_and_is_recorded_on_approve(tmp_path):
    st = Stack()
    op = st.engine_as("operator")
    owner = st.engine_as("owner")
    project = st.seed_board(f"IT-E7-{uuid.uuid4().hex[:6]}")["project_id"]
    admin("repo-bind", "--project-id", project)
    admin("grant", "--username", st.env["CC_OWNER_USERNAME"], "--project-id", project, "--role", "owner")
    agents = [(register(tmp_path, "claude-ai01", [project]), "success", "claude"),
              (register(tmp_path, "codex-ai01", [project], capabilities=("review",)), "review_accept", "codex"),
              (register(tmp_path, "claude-ai02", [project], capabilities=("validation",)), "validate_pass", "claude")]
    t = held_task(op, project, "E7 合併後遺失紀錄")
    tid = t["id"]
    for a, scenario, dialect in agents:
        runner_ctl("start", "--agent-id", a["agent_id"], "--token-file", str(a["token_file"]), "--scenario", scenario, "--dialect", dialect)
    try:
        assert command(op, tid, "ready").status == 200
        t = wait(lambda: task_of(op, tid), lambda x: x["state"] in ("MERGE_PENDING", "NEEDS_ATTENTION", "FAILED"), 240, "MERGE_PENDING")
        assert t["state"] == "MERGE_PENDING", t["state"]
    finally:
        for a, _, _ in agents:
            runner_ctl("stop", "--agent-id", a["agent_id"])
    assert git_inspect(project, "rev-parse", "refs/heads/main") == t["target_sha"]
    simulate_lost_db_commit(st, project, t["candidate_sha"], t["target_sha"])

    c = command(op, tid, "cancel")
    assert c.status == 409 and c.body.get("code") == "already_merged", f"cancel after git merged: {c.status} {c.body}"
    appr = owner.get(f"/api/v1/approvals/{t['merge_approval_id']}").body
    rj = owner.post(f"/api/v1/approvals/{appr['id']}/decision", {"decision": "reject", "digest": appr["digest"],
                    "expected_version": appr["version"], "reason": "x"}, headers={"Idempotency-Key": f"it-{uuid.uuid4()}"})
    assert rj.status == 409 and rj.body.get("code") == "already_merged", f"reject after git merged: {rj.status} {rj.body}"
    assert task_of(op, tid)["state"] == "MERGE_PENDING"

    key = f"task:{tid}:merge_unrecorded"
    x = wait(lambda: [a for a in owner.get("/api/v1/attentions").body["items"] if a["dedup_key"] == key], bool, 30, "attention")[0]
    assert x["severity"] == "critical"

    approve_as_owner(project, t["merge_approval_id"])
    done = task_of(op, tid)
    assert done["state"] == "DONE", done["state"]
    assert done["merge_result"]["already_merged"] is True and done["merge_result"]["merged_sha"] == t["candidate_sha"]
    left = [a for a in owner.get("/api/v1/attentions").body["items"] if a["dedup_key"] == key and a.get("state") != "resolved"]
    assert not left, f"the attention is resolved once the merge is recorded: {left}"
