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


def test_answers_to_questions_are_part_of_the_instructions(claimed):
    """A reviewer on 2026-12-21 rejected real work as "format never confirmed" because only the dev envelope carried
    the person's answer. Every stage reads the answers here."""
    from cc_testkit.fleet import now_iso
    from cc_testkit.stack import idem

    runner, _, claim, task = claimed
    aid, fence = claim["attempt_id"], {"epoch": claim["epoch"], "fencing_token": claim["fencing_token"]}
    assert runner.c.post(f"/api/v1/attempts/{aid}/instructions", fence).body["clarifications"] == []
    event = {"attempt_id": aid, "epoch": claim["epoch"], "seq": 1, "kind": "question", "at": now_iso(),
             "data": {"kind": "text", "prompt": "CSV 還是 JSON？"}}
    assert runner.c.post(f"/api/v1/attempts/{aid}/events", {"events": [event], "fencing_token": claim["fencing_token"]}).status == 202
    done = runner.c.post(f"/api/v1/attempts/{aid}/finish", {**fence, "exit_code": 0, "head_sha": None, "tree_clear": True,
                                                            "outcome": "needs_input"}, headers={"Idempotency-Key": idem()})
    assert done.status == 200 and done.body["attempt_state"] == "needs_input", done.body
    op = Stack().engine_as("operator")
    question, = op.get(f"/api/v1/tasks/{task['id']}/questions").body["items"]
    answered = op.post(f"/api/v1/tasks/{task['id']}/questions/{question['id']}/answer",
                       {"selected": [], "text": "用 CSV", "expected_version": question["version"]}, headers={"Idempotency-Key": idem()})
    assert answered.status == 200, answered.body
    again = None
    for _ in range(60):
        again = runner.claim()
        if again:
            break
    assert again, "the task is dispatched again after the answer"
    runner.ack(again)
    r = runner.c.post(f"/api/v1/attempts/{again['attempt_id']}/instructions",
                      {"epoch": again["epoch"], "fencing_token": again["fencing_token"]})
    assert r.status == 200, r.body
    answer, = r.body["clarifications"]
    assert answer["prompt"] == "CSV 還是 JSON？" and answer["text"] == "用 CSV"
