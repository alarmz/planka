"""PM-1 against the isolated Engine stack."""
from urllib.parse import urlencode
from uuid import uuid4

import pytest
from cc_testkit.dbw import execute
from cc_testkit.fleet import RunnerIdentity, command, held_task, register
from cc_testkit.http import Client
from cc_testkit.stack import Stack, admin

URL = "/api/v1/tasks"


def test_anonymous():  # PM1-R9
    assert Client(Stack().engine_url).get(URL).status == 401


def test_invalid():  # PM1-R8
    viewer = Stack().engine_as("viewer")
    for query in ("state=unknown", "priority=9", "limit=0", "limit=x", "cursor=broken", "q=" + "a" * 101):
        response = viewer.get(f"{URL}?{query}")
        assert response.status == 400
        assert query.split("=")[0] in response.body["message"]


def get(client, **params):
    response = client.get(URL + "?" + urlencode(params, doseq=True))
    assert response.status == 200
    return response.body


@pytest.fixture
def boards():
    stack = Stack()
    a, b, c = [stack.seed_board(f"PM1-{uuid4().hex[:8]}")["project_id"] for _ in range(3)]
    for pid in (a, b):
        admin("grant", "--username", stack.env["CC_VIEWER_USERNAME"], "--project-id", pid, "--role", "viewer")
    return stack, stack.engine_as("viewer"), a, b, c


def test_visibility(boards):  # PM1-R1 PM1-R2 PM1-R7
    stack, viewer, a, b, c = boards
    marker = uuid4().hex
    op = stack.engine_as("operator")
    for pid in (a, b, c):
        held_task(op, pid, marker)
    body = get(viewer, q=marker, group_by="project")
    assert body["total"] == 2
    assert {t["project_id"] for t in body["items"]} == {a, b}
    assert {g["key"]: g["count"] for g in body["groups"]} == {a: 1, b: 1}
    for pid in (c, str(uuid4())):
        assert get(viewer, project_id=pid, group_by="state") == {"total": 0, "groups": [], "items": [], "next_cursor": None}


def test_pages(boards):  # PM1-R6 PM1-R7
    _, viewer, a, _, _ = boards
    ids = execute("""insert into engine.tasks(project_id, title, capability, acceptance_policy)
                     select :'pid', 'Page ' || i, 'dev', 's1-default' from generate_series(1,120) i returning id""", pid=a)
    seen = []
    params = dict(project_id=a, limit=50, group_by="state")
    for size in (50, 50, 20):
        page = get(viewer, **params)
        assert len(page["items"]) == size
        assert page["total"] == sum(g["count"] for g in page["groups"]) == 120
        seen.extend(t["id"] for t in page["items"])
        params["cursor"] = page["next_cursor"]
        assert bool(params["cursor"]) == (size == 50)
    assert page["next_cursor"] is None
    assert seen == sorted(ids)
    assert len(set(seen)) == 120


def test_filters_and_order(boards):  # PM1-R3 PM1-R5 PM1-R7
    _, viewer, a, b, _ = boards
    execute("""insert into engine.tasks(project_id,title,capability,acceptance_policy,state,priority,created_at) values
               (:'a','Alpha_100%', 'dev','s1-default','RUNNING',1,now()),
               (:'a','AlphaX1000','dev','s1-default','READY',4,now()-interval '1 day'),
               (:'b','Alpha','dev','s1-default','DRAFT',2,now()-interval '2 hours')""", a=a, b=b)

    def states(**params):
        return [t["state"] for t in get(viewer, project_id=[a, b], **params)["items"]]

    assert states(sort="state") == ["DRAFT", "READY", "RUNNING"]
    assert states(sort="-priority") == ["READY", "DRAFT", "RUNNING"]
    assert states(sort="created_at") == ["READY", "DRAFT", "RUNNING"]
    assert states(state=["RUNNING", "READY"], sort="state") == ["READY", "RUNNING"]
    assert states(priority=[1, 2], sort="state") == ["DRAFT", "RUNNING"]
    assert states(q="aLPHa_100%") == ["RUNNING"]
    assert states(state=["READY", "RUNNING"], priority=[1, 2], q="alpha") == ["RUNNING"]
    assert states(sort="state", group_by="priority") == ["DRAFT", "READY", "RUNNING"]
    groups = get(viewer, project_id=[a, b], group_by="priority")["groups"]
    assert {g["key"]: g["count"] for g in groups} == {"1": 1, "2": 1, "4": 1}


def test_effective_agent(boards, tmp_path):  # PM1-R3 PM1-R4 PM1-R7
    stack, viewer, a, _, _ = boards
    op = stack.engine_as("operator")
    x = register(tmp_path, "codex-ai01", [a])
    y = register(tmp_path, "claude-ai01", [a])
    runner = RunnerIdentity(stack, y)
    live, pinned, free = [held_task(op, a, title)["id"] for title in ("Live", "Pinned", "Free")]
    assert command(op, pinned, "assign", agent_id=y["agent_id"]).status == 200
    assert command(op, live, "ready").status == 200
    claim = runner.claim()
    assert claim and claim["envelope"]["task_id"] == live
    runner.ack(claim)
    execute("update engine.tasks set pinned_agent=:'x' where id=:'tid'", x=x["agent_id"], tid=live)
    body = get(viewer, project_id=a, agent_id=y["agent_id"], group_by="agent")
    assert {t["id"] for t in body["items"]} == {live, pinned}
    assert body["groups"] == [{"key": y["agent_id"], "label": y["unix_user"], "count": 2}]
    assert all(t["agent_id"] == y["agent_id"] and t["agent_unix_user"] == y["unix_user"] for t in body["items"])
    assert get(viewer, project_id=a, agent_id=x["agent_id"])["total"] == 0
    assert [t["id"] for t in get(viewer, project_id=a, agent_id="none")["items"]] == [free]
    assert runner.finish(claim, exit_code=1).status == 200


def test_unrecognized_agent(boards, tmp_path):  # PM1-R4 PM1-R7 FIX-W1 M1/m1
    _, viewer, a, _, c = boards
    foreign = register(tmp_path, "codex-ai01", [c])["agent_id"]
    # Both foreign and nonexistent pins are unassigned within this project.
    missing = str(uuid4())
    execute("""insert into engine.tasks(project_id,title,capability,acceptance_policy,pinned_agent) values
               (:'a','Foreign','dev','s1-default',:'foreign'),
               (:'a','Missing','dev','s1-default',:'missing')""", a=a, foreign=foreign, missing=missing)
    body = get(viewer, project_id=a, group_by="agent")
    assert body["groups"] == [{"key": "none", "label": "未指定", "count": 2}]
    assert {t["pinned_agent"] for t in body["items"]} == {foreign, missing}
    for item in body["items"]:
        assert item["agent_id"] is item["agent_unix_user"] is item["pinned_agent_unix_user"] is None
    assert get(viewer, project_id=a, agent_id="none", group_by="agent") == body
    assert get(viewer, project_id=a, agent_id=[foreign, missing])["total"] == 0


def test_state_flow_in_both_directions(boards):  # PM1-R5 FIX-W1 M2
    _, viewer, a, _, _ = boards
    execute("""insert into engine.tasks(project_id,title,capability,acceptance_policy,state)
               select :'a', s, 'dev', 's1-default', s from unnest(array['DONE','DRAFT','RUNNING']) as states(s)""", a=a)
    for sort, expected in (("state", ["DRAFT", "RUNNING", "DONE"]), ("-state", ["DONE", "RUNNING", "DRAFT"])):
        assert [t["state"] for t in get(viewer, project_id=a, sort=sort)["items"]] == expected


def test_recent_updates_first_by_default(boards):  # PM1-R5 FIX-W1
    _, viewer, a, _, _ = boards
    execute("""insert into engine.tasks(project_id,title,capability,acceptance_policy,priority,created_at,updated_at) values
               (:'a','A','dev','s1-default',2,'2026-01-01','2026-01-05'),
               (:'a','B','dev','s1-default',1,'2026-01-02','2026-01-04'),
               (:'a','C','dev','s1-default',0,'2026-01-03','2026-01-06')""", a=a)

    def titles(**params):
        return [t["title"] for t in get(viewer, project_id=a, **params)["items"]]

    assert titles() == titles(sort="-updated_at") == ["C", "A", "B"]
    assert titles(sort="updated_at") == ["B", "A", "C"]
    assert titles(sort="created_at") == ["A", "B", "C"]
    assert titles(sort="priority") == ["C", "B", "A"]  # ascending: 0, 1, 2
