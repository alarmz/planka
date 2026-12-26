"""PM-7 against the isolated Engine + Postgres stack."""
from uuid import uuid4

import pytest
from cc_testkit.dbw import execute
from cc_testkit.fleet import RunnerIdentity, command, held_task, register
from cc_testkit.stack import Stack, admin, idem

API = "/api/v1"


@pytest.fixture
def project():
    stack = Stack()
    pid = stack.seed_board(f"PM7-{uuid4().hex[:8]}")["project_id"]
    return stack, stack.engine_as("operator"), pid, f"{API}/projects/{pid}/milestones"


def create(op, url, name="v1", target=None):
    result = op.post(url, {"name": name, "target_date": target})
    assert result.status == 201
    return result.body["id"]


def assign(op, task, mid):
    return op.req("PUT", f"{API}/tasks/{task['id']}/milestone", {"milestone_id": mid})


def check(op, url, expected, reason=None):
    response = op.get(url)
    assert response.status == 200
    assert response.body["health"] == expected
    if reason:
        assert any(reason in r for r in response.body["health_reasons"])
    return response.body


@pytest.mark.parametrize("state", ["HOLD", "BLOCKED"])
def test_transition_age(project, state):
    # PM7-R1 PM7-R2
    _, op, pid, url = project
    check(op, url, "inactive")
    tid = held_task(op, pid, "等待")["id"]
    check(op, url, "on_track")
    execute("update engine.tasks set state=:'state' where id=:'tid'", tid=tid, state=state)
    execute("""update engine.outbox set created_at=now()-interval '80 hours'
               where aggregate_id=:'tid' and type='task.transitioned'""", tid=tid)
    for age, expected in [("71:59", "on_track"), ("72:01", "at_risk")]:
        execute("""update engine.outbox set created_at=now()-:'age'::interval where event_id=(
                   select event_id from engine.outbox where aggregate_id=:'tid' and type='task.transitioned'
                   order by aggregate_version desc limit 1)""", tid=tid, age=age)
        check(op, url, expected)


def submit_task(op, pid):
    task = op.post(f"{API}/projects/{pid}/tasks",
                   {"title": "送審", "capability": "dev", "acceptance_policy": "s1-default"},
                   headers={"Idempotency-Key": idem()})
    assert task.status == 201
    tid = task.body["id"]
    assert command(op, tid, "submit").status == 200
    return op.get(f"{API}/tasks/{tid}").body


def test_canceled_pending_approval(project):
    # PM7-R1 FIX-W4 M2
    _, op, pid, url = project
    held_task(op, pid, "仍有活動")
    task = submit_task(op, pid)
    execute("update engine.approvals set created_at=now()-interval '49 hours' where id=:'aid'", aid=task["approval_id"])
    check(op, url, "at_risk", "核准")
    assert command(op, task["id"], "cancel", reason="不再需要").status == 200
    assert check(op, url, "on_track")["health_reasons"] == []


@pytest.mark.parametrize(("kind", "state", "label"), [("task", "FAILED", "失敗"), ("merge", "NEEDS_ATTENTION", "需處理")])
def test_pending_and_failure(project, kind, state, label):
    # PM7-R1: pending merge even outside MERGE_PENDING
    _, op, pid, url = project
    tid = held_task(op, pid, "等待核准")["id"]
    if kind == "task":
        aid = submit_task(op, pid)["approval_id"]
    else:
        aid, = execute("""insert into engine.approvals(project_id,task_id,subject,digest,policy_version)
                          values(:'pid',:'tid',:'subject','fixture','test') returning id""",
                       pid=pid, tid=tid, subject=f"merge:{tid}")
        execute("update engine.tasks set merge_approval_id=:'aid' where id=:'tid'", tid=tid, aid=aid)
    execute("update engine.approvals set created_at=now()-interval '47 hours 59 minutes' where id=:'aid'", aid=aid)
    check(op, url, "on_track")
    execute("update engine.approvals set created_at=now()-interval '48 hours 1 minute' where id=:'aid'", aid=aid)
    check(op, url, "at_risk", "核准")
    execute("update engine.tasks set state=:'state' where id=:'tid'", state=state, tid=tid)
    result = check(op, url, "off_track", label)
    assert any("核准" in r for r in result["health_reasons"])


def test_question(project, tmp_path):
    # PM7-R1
    stack, op, pid, url = project
    agent = register(tmp_path, "codex-ai02", [pid])
    runner = RunnerIdentity(stack, agent)
    tid = held_task(op, pid, "提問", pinned_agent=agent["agent_id"])["id"]
    assert command(op, tid, "ready").status == 200
    claim = runner.claim()
    assert claim and claim["envelope"]["task_id"] == tid
    runner.ack(claim)
    execute("""insert into engine.task_questions(task_id,attempt_id,agent_id,kind,prompt,min_select,max_select,asked_at,remind_at)
               values(:'tid',:'attempt',:'agent','text','格式？',0,0,now()-interval '23 hours 59 minutes',now()+interval '1 day')""",
            tid=tid, attempt=claim["attempt_id"], agent=agent["agent_id"])
    check(op, url, "on_track")
    execute("update engine.task_questions set asked_at=now()-interval '24 hours 1 minute' where task_id=:'tid'", tid=tid)
    check(op, url, "at_risk", "提問")
    execute("update engine.task_questions set state='canceled' where task_id=:'tid'", tid=tid)
    check(op, url, "on_track")
    assert runner.finish(claim, exit_code=1).status == 200


def test_progress(project):
    # PM7-R1 PM7-R3
    _, op, pid, url = project
    mid = create(op, url)
    path = f"{API}/milestones/{mid}"
    tasks = [held_task(op, pid, f"範圍 {i}") for i in range(7)]
    for task in tasks:
        assert assign(op, task, mid).status == 200
    execute("update engine.tasks set parent_task_id=:'parent' where id=:'child'", parent=tasks[5]["id"], child=tasks[0]["id"])
    execute("update engine.tasks set state='CANCELED' where id=:'tid'", tid=tasks[6]["id"])
    for task in tasks[:3]:
        execute("update engine.tasks set state='DONE' where id=:'tid'", tid=task["id"])
    for days, expected in [(4, "on_track"), (3, "at_risk"), (0, "at_risk"), (-1, "off_track"), (3, "at_risk")]:
        target, = execute("select (now() at time zone 'Asia/Taipei')::date + :'days'::int", days=str(days))
        assert op.req("PATCH", path, {"target_date": target}).status == 200
        m, = check(op, url, expected)["items"]
        assert (m["done"], m["total"], m["overdue_days"]) == (3, 5, int(days == -1))
    execute("update engine.tasks set state='DONE' where id=:'tid'", tid=tasks[3]["id"])
    check(op, url, "on_track")
    row, = op.get(f"{API}/dashboard?project_id={pid}").body["projects"]
    assert row["next_milestone"] == dict(name="v1", target_date=target, done=4, total=5)
    assert row["health"] == "on_track" and row["health_reasons"] == []


def test_assignment_and_delete(project):
    # PM7-R4 PM7-R6
    _, op, pid, url = project
    task = held_task(op, pid, "核准後")
    approval = f"{API}/approvals/{task['approval_id']}"
    digest = op.get(approval).body["digest"]
    mid = create(op, url)
    for value in (mid, None, mid):
        result = assign(op, task, value)
        assert result.status == 200 and result.body == {**task, "milestone_id": value}
    assert op.get(approval).body["digest"] == digest
    assert op.req("DELETE", f"{API}/milestones/{mid}").status == 204
    assert op.get(f"{API}/tasks/{task['id']}").body == {**task, "milestone_id": None}
    assert command(op, task["id"], "ready", expected_version=task["version"]).status == 200


def test_permissions(project):
    # PM7-R5
    stack, op, pid, url = project
    task = held_task(op, pid, "權限")
    other = stack.seed_board(f"PM7-{uuid4().hex[:8]}")["project_id"]
    foreign = create(op, f"{API}/projects/{other}/milestones")
    assert assign(op, task, foreign).status == 400
    mid = create(op, url)
    path = f"{API}/milestones/{mid}"
    note = f"{API}/projects/{pid}/status-note"
    viewer = stack.engine_as("viewer")
    assert viewer.get(url).status == 404
    admin("grant", "--username", stack.env["CC_VIEWER_USERNAME"], "--project-id", pid, "--role", "viewer")
    view = check(viewer, url, "on_track")
    assert not view["can_edit"] and not view["can_edit_note"]
    assert viewer.post(url, {"name": "v2"}).status == 403
    assert viewer.req("PATCH", path, {"name": "v2"}).status == 403
    assert viewer.req("DELETE", path).status == 403
    assert assign(viewer, task, mid).status == 403
    for client in (viewer, op):
        assert client.req("PUT", note, {"note": "備註"}).status == 403
    owner = stack.engine_as("owner")
    assert owner.req("PUT", note, {"note": "字" * 501}).status == 400
    assert owner.req("PUT", note, {"note": "字" * 500}).status == 200
    assert owner.req("PUT", note, {"note": "備註"}).status == 200
    saved = check(owner, url, "on_track")
    assert saved["can_edit_note"] and saved["status_note"] == "備註" and saved["status_note_by"] and saved["status_note_at"]
    assert op.get(f"{API}/dashboard?project_id={pid}").body["projects"][0]["status_note"] == "備註"


def test_names(project):
    # PM7-R7
    _, op, _, url = project
    create(op, url)
    assert op.post(url, {"name": "v1"}).status == 409
    path = f"{API}/milestones/{create(op, url, 'v2')}"
    assert op.req("PATCH", path, {"name": "v1"}).status == 409
    assert op.req("PATCH", path, {"name": "v3", "target_date": None}).body["name"] == "v3"
    for body in ({"name": " "}, {"name": "x" * 81}, {"name": "x", "target_date": "2026-02-29"}):
        assert op.post(url, body).status == 400


def test_groups(project):
    # PM7-R12 (W1)
    _, op, pid, url = project
    mid = create(op, url)
    task = held_task(op, pid, "已分類")
    held_task(op, pid, "未分類")
    assert assign(op, task, mid).status == 200
    path = f"{API}/tasks?project_id={pid}&group_by=milestone"
    body = op.get(path).body
    assert sum(g["count"] for g in body["groups"]) == body["total"] == 2
    assert {g["key"]: g["label"] for g in body["groups"]} == {mid: "v1", "none": "沒有里程碑"}
    assert [t["id"] for t in op.get(f"{path}&milestone_id={mid}").body["items"]] == [task["id"]]


def test_materialized_hold_age(project):
    # PM7-R1 FIX-W4 M1
    stack, op, pid, path = project
    admin("grant", "--username", stack.env["CC_OWNER_USERNAME"], "--project-id", pid, "--role", "owner")
    owner = stack.engine_as("owner")
    spec = op.post(f"/api/v1/projects/{pid}/specs", {"title": "規格"}, headers={"Idempotency-Key": idem()}).body
    proposal = {"tasks": [{"key": "A", "title": "Task A", "capability": "dev", "priority": 1, "requirement_ids": ["REQ-1"], "depends_on": []}]}
    rev = op.post(f"/api/v1/specs/{spec['id']}/revisions", {"content_markdown": "# 規格\n\n內容", "proposal": proposal},
                  headers={"Idempotency-Key": idem()}).body
    url = f"/api/v1/spec-revisions/{rev['id']}"
    rev = owner.get(url).body
    assert owner.post(url + "/approve", {"decision": "approve", "digest": rev["content_digest"], "expected_version": rev["version"],
                                        "reason": "approved"}, headers={"Idempotency-Key": idem()}).status == 200
    rev = op.get(url).body
    result = op.post(url + "/materialize", {"proposal_digest": rev["proposal_digest"], "expected_version": rev["version"]},
                     headers={"Idempotency-Key": idem()})
    assert result.status == 200
    item, = result.body["items"]
    assert item["state"] == "HOLD"
    check(op, path, "on_track")
    execute("""update engine.outbox set created_at=now()-interval '73 hours'
               where aggregate_id=:'tid' and type='task.created'""", tid=item["id"])
    result = check(op, path, "at_risk", "暫停")
    row, = op.get(f"{API}/dashboard?project_id={pid}").body["projects"]
    assert row["health"] == "at_risk" and row["health_reasons"] == result["health_reasons"]


@pytest.mark.parametrize("blank", ["", "  \t\n "])
def test_clear_note(project, blank):
    # PM7-R5 FIX-W4 m3
    stack, _, pid, url = project
    admin("grant", "--username", stack.env["CC_OWNER_USERNAME"], "--project-id", pid, "--role", "owner")
    owner = stack.engine_as("owner")
    path = f"{API}/projects/{pid}/status-note"
    assert owner.req("PUT", path, {"note": " 備註 "}).body["status_note"] == "備註"
    cleared = dict(status_note=None, status_note_by=None, status_note_at=None)
    assert owner.req("PUT", path, {"note": blank}).body == cleared
    saved = check(owner, url, "inactive")
    assert {key: saved[key] for key in cleared} == cleared
