"""P1 regression coverage for the isolated Engine/Runner stack."""
from __future__ import annotations

import os
import time

import pytest
from cc_testkit.fleet import RunnerIdentity, clock_advance, clock_reset, command, now_iso, ready_task, register, runner_ctl
from cc_testkit.stack import Stack, admin, idem, run_script


@pytest.fixture
def task(tmp_path):
    stack = Stack()
    project = stack.seed_board(f"IT-questions-{idem()}")["project_id"]
    operator = stack.engine_as("operator")
    runner = RunnerIdentity(stack, register(tmp_path, "codex-ai02", [project]))
    task = ready_task(operator, project, "P1 question before implementation", retry_budget=2)
    return stack, operator, runner, project, f"/api/v1/tasks/{task['id']}"


def wait_for(read, matches, timeout, description):
    deadline = time.monotonic() + timeout
    value = read()
    while not matches(value) and time.monotonic() < deadline:
        time.sleep(0.5)
        value = read()
    assert matches(value), f"{description}: {value}"
    return value


def claim_started(runner):
    claim = runner.claim()
    assert claim is not None
    runner.ack(claim)
    return claim


def finish(runner, claim, **extra):
    return runner.c.post(
        f"/api/v1/attempts/{claim['attempt_id']}/finish",
        {"epoch": claim["epoch"], "fencing_token": claim["fencing_token"], "exit_code": 0, "head_sha": None, "tree_clear": True, **extra},
        headers={"Idempotency-Key": idem()},
    )


def ask(runner, **extra):
    claim = claim_started(runner)
    event = {"attempt_id": claim["attempt_id"], "epoch": claim["epoch"], "seq": 1, "kind": "question", "at": now_iso(),
             "data": {"kind": "single", "prompt": "Choose a format", "options": [{"key": "1", "label": "CSV"}, {"key": "2", "label": "JSON"}],
                      **extra}}
    sent = runner.c.post(f"/api/v1/attempts/{claim['attempt_id']}/events", {"events": [event], "fencing_token": claim["fencing_token"]})
    assert sent.status == 202, sent.body
    result = finish(runner, claim, outcome="needs_input")
    assert result.status == 200 and result.body["attempt_state"] == "needs_input", result.body
    return claim


def history(client, base):
    response = client.get(f"{base}/questions")
    assert response.status == 200, response.body
    return response.body["items"]


def respond(client, base, question, *, key=None, **extra):
    return client.post(f"{base}/questions/{question['id']}/answer",
                       {"selected": ["2"], "expected_version": question["version"], **extra}, headers={"Idempotency-Key": key or idem()})


def test_question_answer_round_trip_and_retry_budget(task):
    stack, operator, runner, project, base = task
    first = ask(runner)
    question, = history(operator, base)
    current = operator.get(base).body
    assert current["state"] == "NEEDS_ATTENTION" and current["open_question_id"] == question["id"]
    old_attempt, = operator.get(f"{base}/attempts").body["items"]
    assert old_attempt["state"] == "needs_input" and not old_attempt["lease_active"]
    attention = [item for item in operator.get("/api/v1/attentions?state=open").body["items"]
                 if item["dedup_key"] == f"question:{current['id']}"]
    assert len(attention) == 1 and attention[0]["kind"] == "question"
    project_tasks = operator.get(f"/api/v1/projects/{project}/tasks").body["items"]
    assert next(t for t in project_tasks if t["id"] == current["id"])["open_question_id"] == question["id"]

    key = idem()
    assert respond(operator, base, question, selected=["3"]).status == 422
    assert respond(operator, base, question, expected_version=question["version"] + 1).status == 409
    answered = respond(operator, base, question, key=key, text="Use UTF-8")
    assert answered.status == 200 and answered.body["task"]["state"] == "READY"
    assert answered.body["question"]["state"] == "answered" and not answered.body["question"]["can_answer"]
    replay = respond(operator, base, question, key=key, text="Use UTF-8")
    assert replay.status == 200 and replay.body == answered.body
    assert respond(operator, base, question, key=key, selected=["1"]).status == 409
    assert respond(operator, base, question).status == 409
    assert operator.get(base).body["open_question_id"] is None
    assert any(a["id"] == attention[0]["id"] for a in operator.get("/api/v1/attentions?state=resolved").body["items"])

    second = claim_started(runner)
    assert second["attempt_id"] != first["attempt_id"]
    clarification, = second["envelope"]["clarifications"]
    assert clarification == {
        "question_id": question["id"], "kind": "single", "prompt": "Choose a format", "options": question["options"],
        "selected": ["2"], "text": "Use UTF-8", "answered_by": stack.env["CC_OPERATOR_USERNAME"],
        "answered_at": answered.body["question"]["answered_at"],
    }
    result = finish(runner, second, exit_code=1, failure_class="transient_network")
    assert result.status == 200 and result.body["attempt_state"] == "failed"
    assert operator.get(base).body["state"] == "READY"


def test_permissions_and_spec_change(task):
    stack, operator, runner, project, base = task
    ask(runner, requires_owner=True)
    question, = history(operator, base)
    assert not question["can_answer"]
    viewer = stack.engine_as("viewer")
    assert viewer.get(f"{base}/questions").status == 404
    assert respond(viewer, base, question).status == 404
    admin("grant", "--username", stack.env["CC_VIEWER_USERNAME"], "--project-id", project, "--role", "viewer")
    assert not history(viewer, base)[0]["can_answer"]
    assert respond(viewer, base, question).status == 403
    assert respond(operator, base, question).status == 403

    owner = stack.engine_as("owner")
    question, = history(owner, base)
    assert question["can_answer"]
    result = respond(owner, base, question, selected=[], spec_change=True)
    assert result.status == 200 and result.body["task"]["state"] == "NEEDS_ATTENTION"
    q = result.body["question"]
    assert q["state"] == "open" and q["answer"] is None and q["spec_change_requested"]
    assert q["version"] == question["version"] + 1
    attentions = owner.get("/api/v1/attentions?state=open").body["items"]
    assert any(a["dedup_key"] == f"question:{q['task_id']}" and a["message"] == "需要修改規格" for a in attentions)


def test_question_limit(task):
    _, operator, runner, _, base = task
    limit = int(os.environ.get("CC_MAX_QUESTIONS_PER_TASK", "5"))
    for _ in range(limit):
        ask(runner)
        assert respond(operator, base, history(operator, base)[0]).status == 200
    ask(runner)
    current = operator.get(base).body
    assert current["state"] == "NEEDS_ATTENTION" and current["open_question_id"] is None
    assert len(history(operator, base)) == limit
    attentions = operator.get("/api/v1/attentions?state=open").body["items"]
    assert any(a["dedup_key"] == f"question_limit:{current['id']}" for a in attentions)


def test_invalid_question_event_and_finish(task):
    _, operator, runner, _, base = task
    claim = claim_started(runner)
    event = {"attempt_id": claim["attempt_id"], "epoch": claim["epoch"], "seq": 1, "kind": "question", "at": now_iso(),
             "data": {"kind": "single", "prompt": "Bad", "options": []}}
    result = runner.c.post(f"/api/v1/attempts/{claim['attempt_id']}/events", {"events": [event], "fencing_token": claim["fencing_token"]})
    assert result.status == 422
    result = finish(runner, claim, outcome="needs_input")
    assert result.status == 200 and result.body["attempt_state"] == "failed" and result.body["failure_class"] == "evidence_missing"
    assert history(operator, base) == []


def test_cancel_closes_open_question(task):
    _, operator, runner, _, base = task
    ask(runner)
    question, = history(operator, base)
    assert command(operator, question["task_id"], "cancel").status == 200
    current = operator.get(base).body
    assert current["state"] == "CANCELED" and current["open_question_id"] is None
    closed, = history(operator, base)
    assert closed["state"] == "canceled" and not closed["can_answer"]
    assert respond(operator, base, question).status == 409


def test_fake_provider_asks_and_resumes_without_committing_protocol_files(task):
    _, operator, runner, project, base = task
    admin("repo-bind", "--project-id", project)
    agent = runner.agent
    runner_ctl("start", "--agent-id", agent["agent_id"], "--token-file", str(agent["token_file"]),
               "--scenario", "ask_then_success", "--dialect", "codex")
    try:
        waiting = wait_for(lambda: operator.get(base).body, lambda t: t["state"] == "NEEDS_ATTENTION", 90, "fake provider question")
        assert waiting["candidate_sha"] is None
        question, = history(operator, base)
        assert respond(operator, base, question).status == 200
        queued = wait_for(lambda: operator.get(base).body, lambda t: t["state"] == "REVIEW_QUEUED", 90, "fake provider resumed")
        assert queued["candidate_sha"]
        task_git = operator.get(f"{base}/git").body
        assert task_git["candidate_sha"] == queued["candidate_sha"]
        paths = (".cc/question.json", ".cc/clarifications.json")
        result = run_script("git-inspect.sh", project, "rev-list", f"{task_git['target_sha']}..{task_git['candidate_sha']}", "--", *paths)
        assert result.returncode == 0, result.stderr
        assert result.stdout.strip() == ""
        result = run_script("git-inspect.sh", project, "ls-tree", "-r", task_git["candidate_sha"], "--", *paths)
        assert result.returncode == 0, result.stderr
        assert result.stdout.strip() == ""
        attempts = operator.get(f"{base}/attempts").body["items"]
        assert [a["state"] for a in attempts] == ["succeeded", "needs_input"]
    finally:
        runner_ctl("stop", "--agent-id", agent["agent_id"])


def test_due_question_reminds_once_without_answering(task):
    _, operator, runner, _, base = task
    ask(runner)
    question, = history(operator, base)

    def attention():
        return next(a for a in operator.get("/api/v1/attentions?state=open").body["items"]
                    if a["dedup_key"] == f"question:{question['task_id']}")

    assert attention()["severity"] == "info"
    delay = int(os.environ.get("CC_QUESTION_REMIND_S", "86400"))
    try:
        remaining = delay + 1
        while remaining > 0:
            step = min(remaining, 86400)
            clock_advance(step)
            remaining -= step
        reminded = wait_for(attention, lambda a: a["severity"] == "warning", 35, "question reminder")
        time.sleep(16)  # The reminder loop wakes every 15 seconds.
        assert attention()["last_seen_at"] == reminded["last_seen_at"]
        assert attention()["severity"] == "warning"
        assert operator.get(base).body["state"] == "NEEDS_ATTENTION"
        assert history(operator, base) == [question]
    finally:
        clock_reset()
