"""Q-S4-01 (owner 2026-12-15: ok): a local (S3) project whose main moved after validation builds a new candidate that is
reviewed AND validated again, like the GitLab flow (ADR-0018 §6, G4-006): the old review is bound to the old candidate."""
from __future__ import annotations

import subprocess
import uuid

from cc_testkit.fleet import command, held_task, register, runner_ctl
from cc_testkit.stack import ROOT, Stack, admin, idem

from .test_review_batch1 import task_of, wait
from .test_review_batch7 import git_inspect


def advance_main(project: str) -> str:
    """Test-only write: someone else lands a commit on main (same tree, new commit) while the task awaits its merge."""
    env = f"{ROOT}/.state/s1.env"
    base = ["docker", "compose", "-f", f"{ROOT}/deploy/s1/compose.yml", "--env-file", env, "exec", "-T",
            "-e", "GIT_CONFIG_NOSYSTEM=1", "-e", "GIT_CONFIG_GLOBAL=/dev/null", "-e", "HOME=/tmp",
            "-e", "GIT_AUTHOR_NAME=other", "-e", "GIT_AUTHOR_EMAIL=other@example.invalid",
            "-e", "GIT_COMMITTER_NAME=other", "-e", "GIT_COMMITTER_EMAIL=other@example.invalid", "engine",
            "git", "-C", f"/data/git/{project}.git"]
    old = git_inspect(project, "rev-parse", "refs/heads/main")
    p = subprocess.run([*base, "commit-tree", f"{old}^{{tree}}", "-p", old, "-m", "another change landed"],  # noqa: S603
                       capture_output=True, text=True, timeout=60, check=False)
    assert p.returncode == 0, p.stderr
    new = p.stdout.strip()
    p = subprocess.run([*base, "update-ref", "refs/heads/main", new, old], capture_output=True, text=True, timeout=60, check=False)  # noqa: S603
    assert p.returncode == 0, p.stderr
    return new


def test_q_s4_01_local_target_race_reviews_and_validates_the_new_candidate(tmp_path):
    st = Stack()
    op = st.engine_as("operator")
    owner = st.engine_as("owner")
    project = st.seed_board(f"IT-QS401-{uuid.uuid4().hex[:6]}")["project_id"]
    admin("repo-bind", "--project-id", project)
    admin("grant", "--username", st.env["CC_OWNER_USERNAME"], "--project-id", project, "--role", "owner")
    agents = [(register(tmp_path, "claude-ai01", [project]), "success", "claude"),
              (register(tmp_path, "codex-ai01", [project], capabilities=("review",)), "review_accept", "codex"),
              (register(tmp_path, "claude-ai02", [project], capabilities=("validation",)), "validate_pass", "claude")]
    tid = held_task(op, project, "Q-S4-01 target race")["id"]
    for a, scenario, dialect in agents:
        runner_ctl("start", "--agent-id", a["agent_id"], "--token-file", str(a["token_file"]), "--scenario", scenario, "--dialect", dialect)
    try:
        assert command(op, tid, "ready").status == 200
        t = wait(lambda: task_of(op, tid), lambda x: x["state"] in ("MERGE_PENDING", "NEEDS_ATTENTION", "FAILED"), 240, "MERGE_PENDING")
        assert t["state"] == "MERGE_PENDING", t["state"]
        moved = advance_main(project)

        appr = owner.get(f"/api/v1/approvals/{t['merge_approval_id']}").body
        r = owner.post(f"/api/v1/approvals/{appr['id']}/decision", {"decision": "approve", "digest": appr["digest"],
                       "expected_version": appr["version"]}, headers={"Idempotency-Key": idem()})
        assert r.status == 409 and r.body.get("code") == "target_moved", f"{r.status} {r.body}"
        assert r.body["details"]["state"] == "REVIEW_QUEUED", r.body
        assert git_inspect(project, "rev-parse", "refs/heads/main") == moved, "the old candidate is never merged"

        t2 = wait(lambda: task_of(op, tid), lambda x: x["state"] in ("MERGE_PENDING", "NEEDS_ATTENTION", "FAILED"), 240, "MERGE_PENDING again")
        assert t2["state"] == "MERGE_PENDING", t2["state"]
        assert t2["target_sha"] == moved and t2["candidate_sha"] != t["candidate_sha"]
    finally:
        for a, _, _ in agents:
            runner_ctl("stop", "--agent-id", a["agent_id"])
    items = sorted(op.get(f"/api/v1/tasks/{tid}/attempts").body["items"], key=lambda x: x["seq"])
    stages = [x["stage_kind"] for x in items]
    assert stages == ["dev", "review", "validation", "review", "validation"], stages
