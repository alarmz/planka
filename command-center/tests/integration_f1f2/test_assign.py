"""ADR-0021 regressions against the isolated Engine and Planka stack."""
from __future__ import annotations

import time
from uuid import uuid4

import pytest
from cc_testkit.fleet import RunnerIdentity, clock_advance, clock_reset, command, held_task, register, runner_ctl
from cc_testkit.stack import Stack, admin, idem


@pytest.fixture
def project():
    stack = Stack()
    project_id = stack.seed_board(f"P3-{uuid4().hex[:8]}")["project_id"]
    return stack, stack.engine_as("operator"), project_id


def wait_for(read, predicate, timeout=30):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = read()
        if predicate(value):
            return value
        time.sleep(0.25)
    pytest.fail("Expected Engine state was not reached before timeout")


def test_assign_eligibility_reasons_and_viewer_permissions(project, tmp_path):
    stack, op, project_id = project
    other = stack.seed_board(f"P3-other-{uuid4().hex[:8]}")["project_id"]
    good = register(tmp_path, "codex-ai01", [project_id])
    review = register(tmp_path, "claude-ai01", [project_id], ("review",))
    foreign = register(tmp_path, "codex-ai02", [other])
    disabled = register(tmp_path, "codex-mis", [project_id])
    draining = register(tmp_path, "claude-mis", [project_id])
    combined = register(tmp_path, "claude-ai02", [other], ("review",))
    for agent, state in ((disabled, "disabled"), (draining, "draining"), (combined, "disabled")):
        admin("agent-state", "--agent-id", agent["agent_id"], "--state", state)
    admin("agent-state", "--agent-id", good["agent_id"], "--state", "offline")
    task_id = held_task(op, project_id, "指定資格")["id"]
    url = f"/api/v1/tasks/{task_id}/eligible-agents"
    eligible = {"id": good["agent_id"], "unix_user": good["unix_user"], "busy": False, "capabilities": ["dev"], "state": "offline"}
    response = op.get(url)
    assert response.status == 200
    assert response.body == {"items": [eligible], "pinned_agent": None}

    admin("grant", "--username", stack.env["CC_VIEWER_USERNAME"], "--project-id", project_id, "--role", "viewer")
    viewer = stack.engine_as("viewer")
    assert viewer.get(url).body == response.body
    assert command(viewer, task_id, "assign", agent_id=good["agent_id"]).status == 403
    assert stack.engine_as("owner").get(url).status == 200  # held_task gave the approver its project grant

    project_reason = "找不到指定的 agent。"
    capability_reason = "此 agent 不具備任務所需的能力：dev。"
    disabled_reason = "此 agent 已停用。"
    for agent_id, reasons in (
        (review["agent_id"], [capability_reason]),
        (foreign["agent_id"], [project_reason]),
        (disabled["agent_id"], [disabled_reason]),
        (draining["agent_id"], ["此 agent 正在排空。"]),
        (combined["agent_id"], [project_reason]),
        (str(uuid4()), ["找不到指定的 agent。"]),
    ):
        rejected = command(op, task_id, "assign", agent_id=agent_id)
        assert rejected.status == 422
        assert rejected.body["code"] == "validation_failed"
        assert rejected.body["details"]["reasons"] == reasons
    assert op.get(url).body["pinned_agent"] is None


def test_only_pin_can_claim_dev_and_retry_keeps_pin(project, tmp_path):
    stack, op, project_id = project
    pinned = register(tmp_path, "codex-ai01", [project_id])
    spare = register(tmp_path, "codex-ai02", [project_id])
    pin_runner, spare_runner = RunnerIdentity(stack, pinned), RunnerIdentity(stack, spare)
    task_id = held_task(op, project_id, "指定與重試", retry_budget=1)["id"]
    task_url = f"/api/v1/tasks/{task_id}"
    assert command(op, task_id, "assign", agent_id=pinned["agent_id"]).status == 200
    assert op.get(task_url).body["pinned_agent_unix_user"] == pinned["unix_user"]
    assert command(op, task_id, "ready").status == 200
    assert spare_runner.claim() is None
    claim = pin_runner.claim()
    assert claim is not None and claim["envelope"]["task_id"] == task_id
    assert command(op, task_id, "assign", agent_id=None).status == 409
    agents = op.get(f"{task_url}/eligible-agents").body
    assert agents["pinned_agent"] == pinned["agent_id"]
    assert {a["id"]: a["busy"] for a in agents["items"]} == {pinned["agent_id"]: True, spare["agent_id"]: False}

    pin_runner.ack(claim)
    assert pin_runner.finish(claim, exit_code=1).status == 200
    assert op.get(task_url).body["state"] == "NEEDS_ATTENTION"
    assert command(op, task_id, "retry").status == 200
    assert op.get(task_url).body["pinned_agent"] == pinned["agent_id"]
    assert spare_runner.claim() is None
    retried = pin_runner.claim()
    assert retried is not None and retried["envelope"]["task_id"] == task_id


def test_review_and_validation_stay_independent_of_dev_pin(project, tmp_path):
    stack, op, project_id = project
    admin("repo-bind", "--project-id", project_id)
    dev = register(tmp_path, "codex-ai01", [project_id], ("dev", "review", "validation"))
    reviewer = register(tmp_path, "claude-ai01", [project_id], ("review", "validation"))
    validator = register(tmp_path, "codex-ai02", [project_id], ("validation",))
    task_id = held_task(op, project_id, "開發指定後獨立審查及驗證")["id"]

    def task():
        return op.get(f"/api/v1/tasks/{task_id}").body

    def run_stage(agent, scenario, dialect, expected_state):
        args = ("--agent-id", agent["agent_id"])
        runner_ctl("start", *args, "--token-file", str(agent["token_file"]), "--scenario", scenario, "--dialect", dialect)
        try:
            wait_for(task, lambda t: t["state"] == expected_state, timeout=120)
        finally:
            runner_ctl("stop", *args)

    assert command(op, task_id, "assign", agent_id=dev["agent_id"]).status == 200
    assert command(op, task_id, "ready").status == 200
    run_stage(dev, "success", "codex", "REVIEW_QUEUED")
    assert RunnerIdentity(stack, dev).claim() is None
    run_stage(reviewer, "review_accept", "claude", "VALIDATION_QUEUED")
    assert RunnerIdentity(stack, dev).claim() is None
    assert RunnerIdentity(stack, reviewer).claim() is None
    validation = RunnerIdentity(stack, validator).claim()
    assert validation is not None and validation["envelope"]["task_id"] == task_id
    assert validation["envelope"]["stage_kind"] == "validation"
    assert task()["pinned_agent"] == dev["agent_id"]
    attempts = op.get(f"/api/v1/tasks/{task_id}/attempts").body["items"]
    assert {a["stage_kind"]: a["agent_id"] for a in attempts} == {
        "dev": dev["agent_id"], "review": reviewer["agent_id"], "validation": validator["agent_id"],
    }


@pytest.mark.parametrize("action", ["recover", "replace", "clear"])
def test_pin_wait_opens_once_and_resolves(project, tmp_path, action):
    stack, op, project_id = project
    pinned = register(tmp_path, "codex-ai01", [project_id])
    spare = register(tmp_path, "codex-ai02", [project_id])
    pin_runner, spare_runner = RunnerIdentity(stack, pinned), RunnerIdentity(stack, spare)
    task_id = held_task(op, project_id, "指定 agent 等待提醒")["id"]
    task_url = f"/api/v1/tasks/{task_id}"
    # A second task holds the single project slot when testing availability recovery.
    # The pinned agent can then report in without claiming the pinned task.
    blocker = held_task(op, project_id, "佔用專案席位", capability="blocker") if action == "recover" else None
    assert command(op, task_id, "assign", agent_id=pinned["agent_id"]).status == 200
    admin("agent-state", "--agent-id", pinned["agent_id"], "--state", "offline")
    assert command(op, task_id, "ready").status == 200

    def attention():
        resp = op.get("/api/v1/attentions")
        assert resp.status == 200
        return next((a for a in resp.body["items"] if a["dedup_key"] == f"pin_wait:{task_id}"), {})

    try:
        wait_for(lambda: op.get(task_url).body, lambda t: t["wait_reason"] == "pinned_agent_unavailable")
        assert not attention()
        clock_advance(900)
        alert = wait_for(attention, lambda a: a.get("state") == "open")
        assert alert["kind"] == "pin_wait"
        assert spare_runner.claim() is None
        assert op.get(task_url).body["state"] == "READY"
        assert op.get(task_url).body["pinned_agent"] == pinned["agent_id"]

        if action == "recover":
            assert blocker is not None
            admin("project-limit", "--project-id", project_id, "--max-concurrency", "1")
            blocker_runner = RunnerIdentity(stack, register(tmp_path, "claude-ai01", [project_id], ("blocker",)))
            assert command(op, blocker["id"], "ready").status == 200
            assert blocker_runner.claim() is not None
            assert pin_runner.claim() is None
            assert op.get(task_url).body["state"] == "READY"
            assert op.get(task_url).body["pinned_agent"] == pinned["agent_id"]
        else:
            replacement = spare["agent_id"] if action == "replace" else None
            assert command(op, task_id, "assign", agent_id=replacement).status == 200
            updated = op.get(task_url).body
            assert updated["pinned_agent"] == replacement
            assert updated["pinned_agent_unix_user"] == (spare["unix_user"] if replacement else None)
        resolved = wait_for(attention, lambda a: a.get("state") == "resolved")
        assert resolved["id"] == alert["id"] and resolved["occurrences"] == 1
        if action == "clear":
            auto_claim = spare_runner.claim()
            assert auto_claim is not None and auto_claim["envelope"]["task_id"] == task_id
    finally:
        clock_reset()


def test_replan_rebinds_existing_task_and_new_revision_tasks_start_unpinned(project, tmp_path):
    stack, op, project_id = project
    admin("grant", "--username", stack.env["CC_OWNER_USERNAME"], "--project-id", project_id, "--role", "owner")
    owner = stack.engine_as("owner")
    pinned = register(tmp_path, "codex-ai01", [project_id])
    spec = op.post(f"/api/v1/projects/{project_id}/specs", {"title": "重新規劃"}, headers={"Idempotency-Key": idem()})
    assert spec.status == 201
    proposal = {"tasks": [{"key": "A", "title": "開發", "capability": "dev", "priority": 1, "requirement_ids": ["REQ-1"], "depends_on": []}]}

    def approved_materialization(markdown):
        rev = op.post(f"/api/v1/specs/{spec.body['id']}/revisions", {"content_markdown": markdown, "proposal": proposal},
                      headers={"Idempotency-Key": idem()})
        assert rev.status == 201
        path = f"/api/v1/spec-revisions/{rev.body['id']}"
        body = {"decision": "approve", "digest": rev.body["content_digest"], "expected_version": rev.body["version"]}
        assert owner.post(f"{path}/approve", body, headers={"Idempotency-Key": idem()}).status == 200
        current = op.get(path).body
        result = op.post(f"{path}/materialize", {"proposal_digest": current["proposal_digest"], "expected_version": current["version"]},
                         headers={"Idempotency-Key": idem()})
        assert result.status == 200
        return current["id"], result.body["items"][0]

    _, original = approved_materialization("# 版本一")
    assert command(op, original["id"], "assign", agent_id=pinned["agent_id"]).status == 200
    latest_revision, new = approved_materialization("# 版本二")
    assert command(op, original["id"], "replan").status == 200
    rebound = op.get(f"/api/v1/tasks/{original['id']}").body
    assert rebound["spec_revision_id"] == latest_revision
    assert rebound["pinned_agent"] == pinned["agent_id"]
    assert new["id"] != original["id"]
    assert new["pinned_agent"] is None and new["pinned_agent_unix_user"] is None


def test_busy_pin_waits_even_with_idle_spare(project, tmp_path):
    stack, op, project_id = project
    admin("project-limit", "--project-id", project_id, "--max-concurrency", "2")
    agent = register(tmp_path, "codex-ai01", [project_id])
    runner = RunnerIdentity(stack, agent)
    spare = RunnerIdentity(stack, register(tmp_path, "codex-ai02", [project_id]))
    first, second = [held_task(op, project_id, title)["id"] for title in ("執行中", "排隊中")]
    for task_id in (first, second):
        assert command(op, task_id, "assign", agent_id=agent["agent_id"]).status == 200
    assert command(op, first, "ready").status == 200
    lease = runner.claim()
    assert lease is not None
    runner.ack(lease)
    assert command(op, second, "ready").status == 200
    assert spare.claim() is None
    waiting = wait_for(lambda: op.get(f"/api/v1/tasks/{second}").body, lambda t: t["wait_reason"] == "no_idle_agent")
    assert waiting["state"] == "READY"
    assert all(a["dedup_key"] != f"pin_wait:{second}" for a in op.get("/api/v1/attentions").body["items"])
