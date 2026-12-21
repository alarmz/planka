"""ADR-0027: the Engine hands a live runner the text its agent needs, only to the holder of the attempt's lease."""
from __future__ import annotations

import uuid

import pytest
from cc_testkit.fleet import RunnerIdentity, command, held_task, register
from cc_testkit.stack import Stack


@pytest.fixture
def claimed(tmp_path):
    stack = Stack()
    op = stack.engine_as("operator")
    binding = stack.seed_board(f"IT-LIVE-{uuid.uuid4().hex[:12]}")
    project_id = binding["project_id"]
    runner = RunnerIdentity(stack, register(tmp_path, "codex-ai01", [project_id]))
    other = RunnerIdentity(stack, register(tmp_path, "codex-ai02", [project_id]))
    task = held_task(op, project_id, "匯出月報表", requirement_ids=["REQ-1"])
    assert command(op, task["id"], "ready").status == 200
    claim = None
    for _ in range(60):
        claim = runner.claim()
        if claim:
            break
    assert claim, "the runner got the task"
    runner.ack(claim)
    return runner, other, claim, task


def test_lease_holder_reads_the_task_text(claimed):
    runner, _, claim, task = claimed
    aid = claim["attempt_id"]
    r = runner.c.post(f"/api/v1/attempts/{aid}/instructions", {"epoch": claim["epoch"], "fencing_token": claim["fencing_token"]})
    assert r.status == 200, r.body
    assert r.body["task_id"] == task["id"] and r.body["title"] == "匯出月報表"
    assert r.body["requirement_ids"] == ["REQ-1"] and r.body["stage_kind"] == "dev"
    assert r.body["spec"] is None and r.body["rework"] is None
    assert r.body["project"]


def test_other_identities_and_stale_tokens_get_nothing(claimed):
    runner, other, claim, _ = claimed
    aid = claim["attempt_id"]
    body = {"epoch": claim["epoch"], "fencing_token": claim["fencing_token"]}
    assert other.c.post(f"/api/v1/attempts/{aid}/instructions", body).status == 404
    assert runner.c.post(f"/api/v1/attempts/{aid}/instructions", {**body, "fencing_token": "wrong"}).status == 409
    assert runner.c.post(f"/api/v1/attempts/{aid}/instructions", {**body, "epoch": claim["epoch"] + 1}).status == 409
