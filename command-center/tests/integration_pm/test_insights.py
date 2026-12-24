"""PM-6 Insights (ADR-0028 §7) against the isolated Engine stack: GET /insights.

Time-based numbers read wall-clock columns the test clock does not move (outbox.created_at, approvals, attempts,
task_questions, ci_pipelines.updated_at), so every fixture row is written at a chosen absolute time with cc_testkit.dbw
(docs/dev/tickets/pm/README.md「時間相關的測試」). Each test seeds its own project and always filters by it, so rows of
other tests in the same database never enter the numbers."""
from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import uuid4

import pytest
from cc_testkit import dbw
from cc_testkit.fleet import register
from cc_testkit.stack import Stack, admin

STAGE_KEYS = ["planning", "queued", "dev", "check", "merge", "done"]


# ---------------------------------------------------------------- fixtures
@pytest.fixture
def stack() -> Stack:
    return Stack()


def new_project(stack: Stack, label: str) -> str:
    return str(stack.seed_board(f"PM6-{label}-{uuid4().hex[:8]}")["project_id"])


def ts(base: datetime, minutes: float) -> str:
    return (base + timedelta(minutes=minutes)).isoformat()


def insert(sql: str, **params: str) -> None:
    dbw.execute(f"begin;\n{sql}\ncommit;", **params)


def make_task(project_id: str, title: str, base: datetime, steps: list[tuple[str, float]], state: str | None = None) -> str:
    """A task created at `base` in DRAFT; ('RUNNING', 10) = a task.transitioned row into RUNNING at base + 10 min."""
    tid = str(uuid.uuid4())
    params = {"pid": project_id, "tid": tid, "title": title, "created": ts(base, 0),
              "state": state or (steps[-1][0] if steps else "DRAFT")}
    rows, prev = [], "DRAFT"
    for i, (to, minute) in enumerate(steps):
        rows.append(f"(:'pid', :'tid', {i + 2}, 'task.transitioned', jsonb_build_object('from', :'f{i}', 'to', :'t{i}', 'actor', 'test:pm6'), "
                    f":'at{i}'::timestamptz, now())")
        params |= {f"f{i}": prev, f"t{i}": to, f"at{i}": ts(base, minute)}
        prev = to
    sql = ("insert into engine.tasks (id, project_id, title, capability, acceptance_policy, state, created_at, updated_at) "
           "values (:'tid', :'pid', :'title', 'dev', 's1-default', :'state', :'created'::timestamptz, :'created'::timestamptz);")
    if rows:
        sql += ("\ninsert into engine.outbox (project_id, aggregate_id, aggregate_version, type, payload, created_at, published_at) values "
                + ", ".join(rows) + ";")  # noqa: S608 - placeholders only; values go through psql variables
    insert(sql, **params)
    return tid


def add_attempts(task_id: str, agent_id: str, attempts: list[dict[str, Any]], finished: str) -> list[str]:
    """attempts: {stage_kind, state, verdict?, failure_class?}; all finished at `finished`."""
    ids, rows, params = [], [], {"tid": task_id, "agent": agent_id, "fin": finished}
    seq: dict[str, int] = {}
    for i, a in enumerate(attempts):
        aid = str(uuid.uuid4())
        ids.append(aid)
        seq[a["stage_kind"]] = seq.get(a["stage_kind"], 0) + 1
        rows.append(f"(:'a{i}', :'tid', :'k{i}', {seq[a['stage_kind']]}, :'agent', :'s{i}', nullif(:'v{i}', ''), nullif(:'fc{i}', ''), "
                    f":'fin'::timestamptz - interval '5 minutes', :'fin'::timestamptz)")
        params |= {f"a{i}": aid, f"k{i}": a["stage_kind"], f"s{i}": a["state"], f"v{i}": a.get("verdict") or "",
                   f"fc{i}": a.get("failure_class") or ""}
    insert("insert into engine.attempts (id, task_id, stage_kind, seq, agent_id, state, verdict, failure_class, started_at, finished_at) "
           "values " + ", ".join(rows) + ";", **params)  # noqa: S608 - placeholders only
    return ids


def add_pipeline(task_id: str, status: str, updated: str) -> None:
    insert("insert into engine.ci_pipelines (task_id, candidate_sha, ref, pipeline_id, status, source, updated_at) "
           "values (:'tid', :'sha', 'cc/pm6', :'pl', :'st', 'poll', :'up'::timestamptz);",
           tid=task_id, sha=uuid.uuid4().hex + uuid.uuid4().hex[:8], pl=str(uuid.uuid4().int % 10**9), st=status, up=updated)


def record_pipeline(task_id: str, sha: str, pipeline_id: int, status: str, at: str) -> None:
    """The write gitlab_flow.record_pipeline makes for an accepted webhook/poll update, at a chosen time: one ci_pipelines row
    per (task, candidate SHA) that a newer pipeline id overwrites, plus the `ci.pipeline` audit row. (The real webhook path
    needs the GitLab sandbox of tests/integration_s4; G4-009 covers its ordering rule there.)"""
    insert("insert into engine.ci_pipelines (task_id, candidate_sha, ref, pipeline_id, status, source, updated_at) "
           "values (:'tid', :'sha', 'cc/pm6', :'pl'::bigint, :'st', 'webhook', :'at'::timestamptz) "
           "on conflict (task_id, candidate_sha) do update set pipeline_id = excluded.pipeline_id, status = excluded.status, "
           "source = excluded.source, updated_at = excluded.updated_at;\n"
           "insert into engine.audit (at, actor, action, object, result) "
           "values (:'at'::timestamptz, 'git-broker', 'ci.pipeline', 'task:' || :'tid', :'pl' || ' ' || :'st' || ' (webhook)');",
           tid=task_id, sha=sha, pl=str(pipeline_id), st=status, at=at)


def dev(state: str = "succeeded", failure_class: str | None = None) -> dict[str, Any]:
    return {"stage_kind": "dev", "state": state, "failure_class": failure_class}


def review(verdict: str) -> dict[str, Any]:
    return {"stage_kind": "review", "state": "succeeded", "verdict": verdict}


def validation(verdict: str) -> dict[str, Any]:
    return {"stage_kind": "validation", "state": "succeeded", "verdict": verdict}


def straight(dev_min: float = 10, check_min: float = 5, merge_min: float = 20) -> list[tuple[str, float]]:
    """created(0) -> planning 3 -> queued 1 -> dev -> check -> merge -> DONE."""
    d0 = 4
    c0 = d0 + dev_min
    m0 = c0 + check_min
    return [("WAIT_APPROVAL", 1), ("HOLD", 2), ("READY", 3), ("LEASED", d0), ("RUNNING", d0 + 1), ("REVIEW_QUEUED", c0),
            ("REVIEWING", c0 + 1), ("VALIDATION_QUEUED", c0 + 3), ("VALIDATING", c0 + 4), ("MERGE_PENDING", m0), ("DONE", m0 + merge_min)]


def insights(client: Any, *project_ids: str, days: int | str = 7) -> Any:
    q = "&".join([f"project_id={p}" for p in project_ids] + [f"days={days}"])
    return client.get(f"/api/v1/insights?{q}")


def by_stage(body: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {s["stage"]: s for s in body["stages"]}


def hours_ago(h: float) -> datetime:
    return datetime.now(UTC) - timedelta(hours=h)


# ---------------------------------------------------------------- PM6-R1
def test_pm6_r1_known_timeline_gives_stage_times_and_lead_time(stack):
    op = stack.engine_as("operator")
    pid = new_project(stack, "r1")
    make_task(pid, "已知時間軸", hours_ago(3), straight(dev_min=10, check_min=5, merge_min=20))
    r = insights(op, pid)
    assert r.status == 200, r.body
    st = by_stage(r.body)
    assert [s["stage"] for s in r.body["stages"]] == STAGE_KEYS
    assert st["dev"]["median_s"] == 600 and st["dev"]["samples"] == 1
    assert st["check"]["median_s"] == 300 and st["check"]["samples"] == 1
    assert st["merge"]["median_s"] == 1200 and st["merge"]["samples"] == 1
    assert st["planning"]["median_s"] == 180 and st["queued"]["median_s"] == 60
    assert st["dev"]["label"] == "開發" and st["check"]["label"] == "審查與驗證"
    assert r.body["summary"]["done"] == 1
    assert r.body["summary"]["lead_time_median_s"] == (4 + 10 + 5 + 20) * 60
    assert set(r.body["range"]) == {"from", "to"}


# ---------------------------------------------------------------- PM6-R2
def test_pm6_r2_first_pass_rate_and_avg_dev_attempts(stack, tmp_path):
    op = stack.engine_as("operator")
    pid = new_project(stack, "r2")
    agent = register(tmp_path, "codex-ai01", [pid])["agent_id"]
    base = hours_ago(5)
    a = make_task(pid, "一次通過", base, straight())
    b = make_task(pid, "審查退回一次", base, straight())
    fin = ts(base, 30)
    add_attempts(a, agent, [dev(), review("accept"), validation("pass")], fin)
    add_attempts(b, agent, [dev(), review("changes_requested"), dev(), review("accept"), validation("pass")], fin)
    s = insights(op, pid).body["summary"]
    assert s["done"] == 2
    assert s["first_pass_rate"] == 0.5
    assert s["avg_dev_attempts"] == 1.5


# ---------------------------------------------------------------- PM6-R3
def test_pm6_r3_needs_input_and_429_retry_keep_first_pass_ci_rework_does_not(stack, tmp_path):
    op = stack.engine_as("operator")
    pid = new_project(stack, "r3")
    agent = register(tmp_path, "codex-ai01", [pid])["agent_id"]
    base = hours_ago(5)
    infra = make_task(pid, "提問與 429 重跑", base, straight())
    ci = make_task(pid, "CI 失敗退回", base, straight())
    fin = ts(base, 30)
    add_attempts(infra, agent, [dev("needs_input"), dev("failed", "provider_429"), dev(), review("accept"), validation("pass")], fin)
    add_attempts(ci, agent, [dev(), review("accept"), validation("pass"), dev(), review("accept"), validation("pass")], fin)
    add_pipeline(ci, "failed", ts(base, 20))
    s = insights(op, pid).body["summary"]
    assert s["done"] == 2
    assert s["first_pass_rate"] == 0.5, "only the task with needs_input/429 retries is a first pass"
    assert s["avg_dev_attempts"] == 1.5


# ---------------------------------------------------------------- PM6-R4
def test_pm6_r4_rework_dev_time_is_both_spans_and_recovery_in_review_counts_as_check(stack):
    op = stack.engine_as("operator")
    pid = new_project(stack, "r4")
    steps = [("READY", 1), ("LEASED", 2), ("RUNNING", 3),           # dev span 1: 2 -> 12 = 10 min
             ("REVIEW_QUEUED", 12), ("REVIEWING", 13),             # check 1 + 2
             ("RECOVERY_PENDING", 15),                             # recovery during review: 4 min -> check
             ("REVIEW_QUEUED", 19), ("REVIEWING", 20),             # check 1 + 1 (changes requested)
             ("READY", 21), ("LEASED", 22), ("RUNNING", 23),       # queued 1; dev span 2: 22 -> 29 = 7 min
             ("REVIEW_QUEUED", 29), ("REVIEWING", 30), ("VALIDATION_QUEUED", 31), ("VALIDATING", 32),  # check 4
             ("MERGE_PENDING", 33), ("DONE", 34)]
    make_task(pid, "來回重做", hours_ago(3), steps)
    st = by_stage(insights(op, pid).body)
    assert st["dev"]["median_s"] == (10 + 7) * 60
    assert st["check"]["median_s"] == (1 + 2 + 4 + 1 + 1 + 4) * 60
    assert st["queued"]["median_s"] == (1 + 1) * 60
    assert st["merge"]["median_s"] == 60


# ---------------------------------------------------------------- PM6-R5
def test_pm6_r5_ci_failure_rate_one_of_three_and_null_without_pipelines(stack):
    op = stack.engine_as("operator")
    pid = new_project(stack, "r5")
    empty = new_project(stack, "r5-empty")
    base = hours_ago(2)
    for i, status in enumerate(("success", "failed", "success")):
        t = make_task(pid, f"pipeline {i}", base, [("READY", 1)])
        add_pipeline(t, status, ts(base, 10))
    running = make_task(pid, "pipeline 還在跑", base, [("READY", 1)])
    add_pipeline(running, "running", ts(base, 10))  # not ended: not counted
    assert insights(op, pid).body["summary"]["ci_failure_rate"] == pytest.approx(1 / 3, abs=0.01)
    assert insights(op, empty).body["summary"]["ci_failure_rate"] is None


def test_pm6_r5_rerun_of_the_same_candidate_counts_the_overwritten_pipeline(stack):
    """PM-R6 #1: a newer pipeline of the same task and SHA overwrites the ci_pipelines row (G4-009). #1 failed and #2 passed
    is 1 of 2; while #2 is still running, #1 alone is 1 of 1."""
    op = stack.engine_as("operator")
    pid = new_project(stack, "r5-rerun")
    running_pid = new_project(stack, "r5-rerun-running")
    base = hours_ago(2)
    sha = uuid.uuid4().hex + uuid.uuid4().hex[:8]
    t = make_task(pid, "同一版本重跑", base, [("READY", 1)])
    record_pipeline(t, sha, 5001, "running", ts(base, 10))
    record_pipeline(t, sha, 5001, "failed", ts(base, 20))
    record_pipeline(t, sha, 5002, "running", ts(base, 30))
    record_pipeline(t, sha, 5002, "success", ts(base, 40))
    assert insights(op, pid).body["summary"]["ci_failure_rate"] == 0.5

    t2 = make_task(running_pid, "重跑還在跑", base, [("READY", 1)])
    record_pipeline(t2, sha, 6001, "failed", ts(base, 20))
    record_pipeline(t2, sha, 6002, "running", ts(base, 30))
    assert insights(op, running_pid).body["summary"]["ci_failure_rate"] == 1.0


# ---------------------------------------------------------------- PM6-R6
def test_pm6_r6_tasks_done_outside_the_range_are_not_counted_and_days_is_validated(stack):
    op = stack.engine_as("operator")
    pid = new_project(stack, "r6")
    make_task(pid, "最近完成", hours_ago(24), straight())
    make_task(pid, "十天前完成", hours_ago(24 * 10), straight())
    assert insights(op, pid, days=7).body["summary"]["done"] == 1
    assert insights(op, pid, days=30).body["summary"]["done"] == 2
    assert insights(op, pid, days=90).body["summary"]["done"] == 2
    for bad in ("1", "14", "365", "abc", "0", "%C2%B2", "07"):  # ² passes str.isdigit() but not int(): must be 400, not 500
        r = insights(op, pid, days=bad)
        assert r.status == 400, (bad, r.status, r.body)
        assert r.body["code"] == "validation_failed"


# ---------------------------------------------------------------- PM6-R7
def test_pm6_r7_projects_without_a_grant_do_not_count_anywhere(stack, tmp_path):
    seen = new_project(stack, "r7-seen")
    hidden = new_project(stack, "r7-hidden")
    admin("grant", "--username", stack.env["CC_VIEWER_USERNAME"], "--project-id", seen, "--role", "viewer")
    viewer = stack.engine_as("viewer")
    seen_agent = register(tmp_path, "claude-ai01", [seen])
    hidden_agent = register(tmp_path, "codex-ai02", [hidden])
    base = hours_ago(4)
    t1 = make_task(seen, "看得到", base, straight())
    add_attempts(t1, seen_agent["agent_id"], [dev(), review("accept"), validation("pass")], ts(base, 30))
    add_pipeline(t1, "success", ts(base, 20))
    for i in range(2):
        t = make_task(hidden, f"看不到 {i}", base, straight())
        add_attempts(t, hidden_agent["agent_id"], [dev(), dev("failed", "provider_429"), review("changes_requested")], ts(base, 30))
        add_pipeline(t, "failed", ts(base, 20))

    body = insights(viewer, seen, hidden).body
    assert body["summary"]["done"] == 1
    assert body["summary"]["ci_failure_rate"] == 0.0
    assert body["summary"]["first_pass_rate"] == 1.0
    agents = {a["agent_id"] for a in body["agents"]}
    assert seen_agent["agent_id"] in agents
    assert hidden_agent["agent_id"] not in agents

    unfiltered = viewer.get("/api/v1/insights?days=7").body
    assert hidden_agent["agent_id"] not in {a["agent_id"] for a in unfiltered["agents"]}

    # a project without a grant reads exactly like one that does not exist: 200 and nothing in it
    only_hidden, missing = insights(viewer, hidden), insights(viewer, str(uuid4()))
    assert only_hidden.status == missing.status == 200
    assert only_hidden.body["summary"] == missing.body["summary"]
    assert only_hidden.body["summary"]["done"] == 0 and only_hidden.body["agents"] == []


# ---------------------------------------------------------------- PM6-R8
# 整合者決定（PM-R6 待確認 1）: each number has its own denominator. R8 is「no source has any sample -> every number null」;
# pipelines or answered approvals without a done task still give their own numbers.
def test_pm6_r8_no_sample_in_any_source_gives_nulls_zero_done_and_200(stack):
    op = stack.engine_as("operator")
    pid = new_project(stack, "r8")
    make_task(pid, "還在跑", hours_ago(1), [("READY", 1), ("LEASED", 2), ("RUNNING", 3)])
    r = insights(op, pid)
    assert r.status == 200
    assert r.body["summary"] == {"done": 0, "lead_time_median_s": None, "first_pass_rate": None, "avg_dev_attempts": None,
                                 "ci_failure_rate": None}
    assert [s["stage"] for s in r.body["stages"]] == STAGE_KEYS
    assert all(s["median_s"] is None and s["samples"] == 0 for s in r.body["stages"])
    assert r.body["waiting_on_people"] == {"approval_median_s": None, "merge_approval_median_s": None, "question_answer_median_s": None}
    assert r.body["agents"] == []


def test_pm6_r8_without_done_tasks_each_other_source_keeps_its_own_number(stack):
    op = stack.engine_as("operator")
    pid = new_project(stack, "r8-mixed")
    base = hours_ago(3)
    t = make_task(pid, "還沒完成，但有 CI 與核准", base, [("WAIT_APPROVAL", 1), ("READY", 61), ("LEASED", 62), ("RUNNING", 63)])
    add_pipeline(t, "failed", ts(base, 70))
    add_pipeline(t, "success", ts(base, 80))
    insert("insert into engine.approvals (project_id, task_id, subject, digest, policy_version, decision, created_at, decided_at) values "
           "(:'pid', :'tid', 'task:' || :'tid', 'pm6', 's1-default', 'approve', :'a0'::timestamptz, :'a1'::timestamptz);",
           pid=pid, tid=t, a0=ts(base, 1), a1=ts(base, 61))
    r = insights(op, pid)
    assert r.status == 200
    s = r.body["summary"]
    assert s["done"] == 0
    assert s["lead_time_median_s"] is None and s["first_pass_rate"] is None and s["avg_dev_attempts"] is None
    assert s["ci_failure_rate"] == 0.5, "pipelines have their own denominator"
    assert r.body["waiting_on_people"]["approval_median_s"] == 3600, "approvals have their own denominator"
    assert all(st["median_s"] is None and st["samples"] == 0 for st in r.body["stages"]), "stages count done tasks only"


# ---------------------------------------------------------------- PM6-R14
def test_pm6_r14_waiting_on_people_equals_the_fixture_gaps(stack, tmp_path):
    op = stack.engine_as("operator")
    pid = new_project(stack, "r14")
    agent = register(tmp_path, "codex-ai01", [pid])["agent_id"]
    base = hours_ago(6)
    t = make_task(pid, "等人", base, straight())
    insert("insert into engine.approvals (project_id, task_id, subject, digest, policy_version, decision, created_at, decided_at) values "
           "(:'pid', :'tid', 'task:' || :'tid', 'pm6', 's1-default', 'approve', :'a0'::timestamptz, :'a1'::timestamptz), "
           "(:'pid', :'tid', 'merge:' || :'tid', 'pm6', 'merge-v1', 'approve', :'m0'::timestamptz, :'m1'::timestamptz);",
           pid=pid, tid=t, a0=ts(base, 0), a1=ts(base, 60), m0=ts(base, 100), m1=ts(base, 120))
    attempt = add_attempts(t, agent, [dev("needs_input")], ts(base, 30))[0]
    insert("insert into engine.task_questions (task_id, attempt_id, agent_id, kind, prompt, min_select, max_select, state, answer, "
           "answered_at, asked_at, remind_at) values (:'tid', :'aid', :'agent', 'text', '要用哪個資料庫？', 0, 0, 'answered', "
           "'{\"selected\": [], \"text\": \"Postgres\"}'::jsonb, :'q1'::timestamptz, :'q0'::timestamptz, :'q0'::timestamptz);",
           tid=t, aid=attempt, agent=agent, q0=ts(base, 30), q1=ts(base, 40))
    w = insights(op, pid).body["waiting_on_people"]
    assert w["approval_median_s"] == 3600
    assert w["merge_approval_median_s"] == 1200
    assert w["question_answer_median_s"] == 600
