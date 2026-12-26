"""PM-4 saved views against the isolated Engine + Postgres stack (ADR-0028 §5). Requirements PM4-R5, R6, R10, R11.

Users of the stack: operator (operator grant on every seeded project), owner (owner grant given here), viewer, and outsider
(never granted anything). A view of mine belongs to the account, not to a project, so every test clears the accounts it
uses first: the stack is shared with the other suites."""
from __future__ import annotations

import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Any
from uuid import uuid4

import pytest
from cc_testkit import dbw
from cc_testkit.dbq import query
from cc_testkit.http import Client, Resp
from cc_testkit.stack import Stack, admin

V = "/api/v1/views"


def create(c: Client, name: str, q: str = "state=RUNNING", project_id: str | None = None) -> Resp:
    return c.post(V, {"name": name, "query": q, **({"project_id": project_id} if project_id else {})})


def patch(c: Client, view_id: str, **body: Any) -> Resp:
    return c.req("PATCH", f"{V}/{view_id}", body)


def delete(c: Client, view_id: str) -> Resp:
    return c.req("DELETE", f"{V}/{view_id}")


def listed(c: Client) -> list[dict[str, Any]]:
    r = c.get(V)
    assert r.status == 200, f"GET /views HTTP {r.status} {r.body}"
    items: list[dict[str, Any]] = r.body["items"]
    return items


def by_id(c: Client, view_id: str) -> dict[str, Any] | None:
    return next((v for v in listed(c) if v["id"] == view_id), None)


def clear_mine(c: Client) -> None:
    for v in listed(c):
        if v["project_id"] is None:
            assert delete(c, v["id"]).status == 204


def audits(view_id: str) -> list[dict[str, Any]]:
    return query("select actor, action, result, correlation_id from engine.audit where object = %s order by id", [f"view:{view_id}"])


def view_audits_of(r: Resp) -> list[dict[str, Any]]:
    """Every view.* audit row written by the request that got this answer (found by its correlation id, so what other
    suites write on the shared stack at the same time does not count)."""
    cid = {k.lower(): val for k, val in r.headers.items()}.get("x-correlation-id")
    assert cid, f"the answer carries no correlation id: HTTP {r.status} {r.body}"
    return query("select action, object, result from engine.audit where correlation_id = %s and action like 'view.%%'", [cid])


# ---- a second database session that holds a lock, so a request can be made to wait at a known place (FIX-W7 #1)
# The session takes the lock the request will need (the advisory lock of a project's list of shared views, or the row of
# one view) and keeps it until the owner's grant on the project is no longer "owner" - each statement of the loop sees
# what is committed by then - or for 20 seconds at most. `tag` is a second advisory lock that only names the session.
HOLD = """
select set_config('cc.tag', :'tag', false), set_config('cc.scope', :'scope', false), set_config('cc.view', :'view', false),
       set_config('cc.project', :'project', false), set_config('cc.username', :'username', false);
do $$
declare i int := 0;
begin
  if current_setting('cc.scope') <> '' then
    perform pg_advisory_xact_lock(hashtextextended(current_setting('cc.scope'), 0));
  end if;
  if current_setting('cc.view') <> '' then
    perform 1 from engine.saved_views where id = current_setting('cc.view')::uuid for update;
  end if;
  perform pg_advisory_xact_lock(hashtextextended(current_setting('cc.tag'), 0));
  while i < 200 and exists (select 1 from engine.project_grants g join engine.users u on u.id = g.user_id
                            where g.project_id = current_setting('cc.project')::uuid
                              and u.username = current_setting('cc.username') and g.role = 'owner') loop
    perform pg_sleep(0.1);
    i := i + 1;
  end loop;
end $$;
"""
HOLDER = """select pid from pg_locks where locktype = 'advisory' and granted and objsubid = 1
            and ((classid::bigint << 32) | objid::bigint) = hashtextextended(%s, 0)"""
WAITING = "select count(*)::int as n from pg_locks w where not w.granted and %s = any(pg_blocking_pids(w.pid))"


def wait_for(what: str, fn: Callable[[], Any], timeout: float = 15.0) -> Any:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        v = fn()
        if v:
            return v
        time.sleep(0.1)
    raise AssertionError(f"precondition: {what}")


def change_grant(stack: Stack, project_id: str, to: str) -> None:
    """Take the owner's grant away ("revoke") or make it another role."""
    username = stack.env["CC_OWNER_USERNAME"]
    if to == "revoke":
        assert admin("revoke", "--username", username, "--project-id", project_id) == {"revoked": 1}
    else:
        admin("grant", "--username", username, "--project-id", project_id, "--role", to)


def while_waiting(stack: Stack, project_id: str, request: Callable[[], Resp], to: str, scope: str = "", view: str = "") -> Resp:
    """The answer to `request` when the owner's grant changes to `to` while the request waits for the lock (`scope`: the
    advisory lock of a list of views; `view`: the row of a view). The grant change is committed before the lock is free."""
    tag = f"pm4-race:{uuid4()}"
    with ThreadPoolExecutor(2) as pool:
        holder = pool.submit(dbw.execute, HOLD, tag=tag, scope=scope, view=view, project=project_id,
                             username=stack.env["CC_OWNER_USERNAME"])
        pid = wait_for("the other session holds the lock", lambda: [r["pid"] for r in query(HOLDER, [tag])])[0]
        answer = pool.submit(request)
        wait_for("the request waits for the lock of the other session", lambda: query(WAITING, [pid])[0]["n"])
        assert not answer.done(), "precondition: the request is still waiting when the grant changes"
        change_grant(stack, project_id, to)
        r = answer.result(timeout=60)
        holder.result(timeout=60)
    return r


@pytest.fixture
def world():
    """One project: `owner` owns it, `operator` operates it, `viewer` views it, `outsider` has no grant."""
    stack = Stack()
    label = f"PM4-{uuid4().hex[:8]}"
    project_id = stack.seed_board(label)["project_id"]  # grants the operator
    admin("grant", "--username", stack.env["CC_OWNER_USERNAME"], "--project-id", project_id, "--role", "owner")
    admin("grant", "--username", stack.env["CC_VIEWER_USERNAME"], "--project-id", project_id, "--role", "viewer")
    people = {who: stack.engine_as(who) for who in ("owner", "operator", "viewer", "outsider")}
    for c in people.values():
        clear_mine(c)
    yield stack, project_id, label, people
    for c in people.values():
        clear_mine(c)


# ---------------------------------------------------------------- the two kinds, as the contract shapes them
def test_view_of_mine_round_trip(world):
    _stack, _project_id, _label, who = world
    q = "group=state&layout=board&q=%E7%99%BB%E5%85%A5&sort=updated&state=RUNNING&state=READY"
    r = create(who["operator"], "  進行中的登入  ", q)
    assert r.status == 201, r.body
    v = r.body
    assert set(v) == {"id", "name", "project_id", "project_name", "query", "can_edit", "updated_at"}
    assert (v["name"], v["project_id"], v["project_name"], v["query"], v["can_edit"]) == ("進行中的登入", None, None, q, True)
    assert by_id(who["operator"], v["id"]) == v
    # PM4-R5: nobody else sees it, whatever their role in a shared project
    for other in ("owner", "viewer", "outsider"):
        assert by_id(who[other], v["id"]) is None

    r = patch(who["operator"], v["id"], name="改名後", query="state=DONE")
    assert r.status == 200, r.body
    assert (r.body["id"], r.body["name"], r.body["query"]) == (v["id"], "改名後", "state=DONE")
    assert r.body["updated_at"] >= v["updated_at"]
    assert patch(who["operator"], v["id"], name="只改名").body["query"] == "state=DONE"
    assert patch(who["operator"], v["id"], query="").body["name"] == "只改名"

    r = delete(who["operator"], v["id"])
    assert (r.status, r.body) == (204, None)
    assert by_id(who["operator"], v["id"]) is None
    assert delete(who["operator"], v["id"]).status == 404


def test_shared_view_is_seen_by_everyone_with_a_grant_and_edited_by_owners(world):
    _stack, project_id, label, who = world
    r = create(who["owner"], "本週要合併", "state=MERGE_PENDING&sort=updated", project_id)
    assert r.status == 201, r.body
    v = r.body
    name = next(p["name"] for p in who["owner"].get("/api/v1/projects").body["items"] if p["id"] == project_id)
    assert name, f"precondition: the seeded project {label} has a name"
    assert (v["project_id"], v["project_name"], v["can_edit"]) == (project_id, name, True)
    for other in ("operator", "viewer"):
        seen = by_id(who[other], v["id"])
        assert seen == {**v, "can_edit": False}, other
    assert by_id(who["outsider"], v["id"]) is None


# ---------------------------------------------------------------- PM4-R5
def test_pm4_r5_only_a_project_owner_creates_a_shared_view(world):
    _stack, project_id, _label, who = world
    for other in ("operator", "viewer"):
        r = create(who[other], f"{other} 想共用", "state=RUNNING", project_id)
        assert (r.status, r.body["code"]) == (403, "forbidden"), other
    r = create(who["outsider"], "外人想共用", "state=RUNNING", project_id)
    assert (r.status, r.body["code"]) == (404, "not_found")
    # a project that does not exist reads exactly like one without a grant
    ghost = create(who["outsider"], "外人想共用", "state=RUNNING", str(uuid4()))
    assert (ghost.status, ghost.body["code"], ghost.body["message"]) == (404, "not_found", r.body["message"])
    assert [v for v in listed(who["owner"]) if v["project_id"] == project_id] == []


def test_pm4_r5_non_owner_in_the_project_may_not_change_or_delete_a_shared_view(world):
    _stack, project_id, _label, who = world
    v = create(who["owner"], "共用", "state=RUNNING", project_id).body
    for other in ("operator", "viewer"):
        assert patch(who[other], v["id"], name="被改了").status == 403, other
        assert patch(who[other], v["id"], query="state=DONE").status == 403, other
        assert delete(who[other], v["id"]).status == 403, other
    assert by_id(who["owner"], v["id"]) == v  # nothing changed


def test_pm4_r5_another_owner_of_the_project_may_change_a_shared_view(world):
    stack, project_id, _label, who = world
    v = create(who["owner"], "共用", "state=RUNNING", project_id).body
    admin("grant", "--username", stack.env["CC_VIEWER_USERNAME"], "--project-id", project_id, "--role", "owner")
    try:
        assert by_id(who["viewer"], v["id"])["can_edit"] is True
        assert patch(who["viewer"], v["id"], name="另一位 owner 改的").status == 200
        assert by_id(who["owner"], v["id"])["name"] == "另一位 owner 改的"
    finally:
        admin("grant", "--username", stack.env["CC_VIEWER_USERNAME"], "--project-id", project_id, "--role", "viewer")


def test_pm4_r5_someone_elses_private_view_and_a_shared_view_without_a_grant_are_404(world):
    _stack, project_id, _label, who = world
    private = create(who["operator"], "operator 自己的", "state=RUNNING").body
    team = create(who["owner"], "共用", "state=RUNNING", project_id).body
    missing = str(uuid4())
    answers = []
    for target, callers in ((private["id"], ("owner", "viewer", "outsider")), (team["id"], ("outsider",)), (missing, ("owner", "outsider"))):
        for caller in callers:
            for r in (patch(who[caller], target, name="x"), patch(who[caller], target, query="state=DONE"), delete(who[caller], target)):
                assert (r.status, r.body["code"]) == (404, "not_found"), (target, caller)
                answers.append(r.body["message"])
    assert len(set(answers)) == 1, "404 must not tell a hidden view from a missing one"
    assert patch(who["outsider"], "not-a-uuid", name="x").status == 404
    assert by_id(who["operator"], private["id"]) == private
    assert by_id(who["owner"], team["id"]) == team


def test_pm4_r5_validation_does_not_reveal_a_hidden_view(world):
    """A bad body against a view the caller cannot see is still 404: otherwise a 400 would confirm the id exists."""
    _stack, project_id, _label, who = world
    team = create(who["owner"], "共用", "state=RUNNING", project_id).body
    assert patch(who["outsider"], team["id"], name="").status == 404
    assert patch(who["outsider"], team["id"], query="project_id=" + project_id).status == 404
    assert patch(who["operator"], team["id"], name="").status == 403


# ---------------------------------------------------------------- PM4-R5 (FIX-W7 #1): the grant changes while the write waits
REFUSED = {"revoke": (404, "not_found"), "operator": (403, "forbidden")}


@pytest.mark.parametrize("to", ["revoke", "operator"])
@pytest.mark.parametrize("full", [False, True])
def test_pm4_r5_create_shared_is_refused_when_the_grant_changes_while_it_waits_for_the_list(world, to, full):
    """The owner check passes, the request waits for the project's list of shared views, an administrator takes the
    grant away (or makes it operator) and commits: the write must be refused like any request without the role - also
    when the list is full, where a 409 would tell that the project exists and how many views it has."""
    stack, project_id, _label, who = world
    kept = [create(who["owner"], f"共用 {i + 1}", "state=RUNNING", project_id).body for i in range(20 if full else 1)]
    r = while_waiting(stack, project_id, lambda: create(who["owner"], "等待時被撤權", "state=DONE", project_id), to,
                      scope=f"saved_views:project:{project_id}")
    assert (r.status, r.body["code"]) == REFUSED[to], r.body
    assert "limit" not in str(r.body)
    if to == "revoke":
        ghost = create(who["outsider"], "外人", "state=DONE", str(uuid4()))
        assert r.body["message"] == ghost.body["message"], "reads like a project that does not exist"
    assert view_audits_of(r) == []
    # saved_views is closed to the read-only role (view names are private): read it with the fixture connection
    assert dbw.execute("select id::text || '|' || name || '|' || query from engine.saved_views where project_id = :'p' order by created_at, id",
                       p=project_id) == [f"{v['id']}|{v['name']}|{v['query']}" for v in kept]


@pytest.mark.parametrize("to", ["revoke", "operator"])
def test_pm4_r5_update_and_delete_shared_are_refused_when_the_grant_changes_while_they_wait_for_the_view(world, to):
    stack, project_id, _label, who = world
    acts: list[Callable[[str], Resp]] = [lambda vid: patch(who["owner"], vid, name="等待時被撤權", query="state=DONE"),
                                         lambda vid: delete(who["owner"], vid)]
    for act in acts:
        admin("grant", "--username", stack.env["CC_OWNER_USERNAME"], "--project-id", project_id, "--role", "owner")
        v = create(who["owner"], "共用", "state=RUNNING", project_id).body
        before = audits(v["id"])
        r = while_waiting(stack, project_id, lambda act=act, v=v: act(v["id"]), to, view=v["id"])
        assert (r.status, r.body["code"]) == REFUSED[to], r.body
        if to == "revoke":
            assert r.body["message"] == delete(who["outsider"], str(uuid4())).body["message"], "reads like a view that does not exist"
        assert view_audits_of(r) == []
        assert audits(v["id"]) == before
        assert by_id(who["operator"], v["id"]) == {**v, "can_edit": False}, "the view is as it was"


# ---------------------------------------------------------------- PM4-R6
def test_pm4_r6_shared_views_of_a_project_i_have_no_grant_on_are_not_listed(world):
    stack, project_id, _label, who = world
    secret_name, secret_query = f"機密檢視-{uuid4().hex[:6]}", "q=%E4%BD%B5%E8%B3%BC%E6%A1%88&state=RUNNING"
    v = create(who["owner"], secret_name, secret_query, project_id).body
    r = who["outsider"].get(V)
    assert r.status == 200
    assert v["id"] not in str(r.body) and secret_name not in str(r.body) and "%E4%BD%B5%E8%B3%BC%E6%A1%88" not in str(r.body)
    assert all(x["project_id"] != project_id for x in r.body["items"])

    # the grant decides at read time: taken away, the view is gone from the list - also for the owner who made it
    other = stack.seed_board(f"PM4-other-{uuid4().hex[:8]}")["project_id"]
    admin("grant", "--username", stack.env["CC_OWNER_USERNAME"], "--project-id", other, "--role", "owner")
    w = create(who["owner"], "另一個專案的共用", "state=DONE", other).body
    assert by_id(who["operator"], w["id"]) is not None       # seed_board granted the operator
    assert by_id(who["viewer"], w["id"]) is None             # the viewer has no grant on the second project
    admin("revoke", "--username", stack.env["CC_OWNER_USERNAME"], "--project-id", other)
    assert by_id(who["owner"], w["id"]) is None
    assert patch(who["owner"], w["id"], name="還想改").status == 404
    assert delete(who["owner"], w["id"]).status == 404


def test_pm4_r6_shared_view_query_with_project_id_is_400(world):
    _stack, project_id, _label, who = world
    for q in (f"project_id={project_id}", f"state=RUNNING&project_id={project_id}", f"project%5Fid={project_id}"):
        r = create(who["owner"], "共用", q, project_id)
        assert (r.status, r.body["code"]) == (400, "validation_failed"), q
    v = create(who["owner"], "共用", "state=RUNNING", project_id).body
    assert patch(who["owner"], v["id"], query=f"project_id={project_id}").status == 400
    assert by_id(who["owner"], v["id"])["query"] == "state=RUNNING"
    # a view of mine may name projects
    mine = create(who["owner"], "我的", f"project_id={project_id}&state=RUNNING")
    assert mine.status == 201 and mine.body["query"] == f"project_id={project_id}&state=RUNNING"


# ---------------------------------------------------------------- PM4-R10
@pytest.mark.parametrize(("name", "q"), [
    ("", "state=RUNNING"), ("   ", "state=RUNNING"), ("字" * 61, "state=RUNNING"),   # name blank or over 60
    ("好名字", "q=" + "a" * 1999),                                                    # query over 2,000
    ("好名字", "view=abc"), ("好名字", "state=RUNNING&page=2"), ("好名字", "?state=RUNNING"),  # keys that are not allowed
])
def test_pm4_r10_bad_name_or_query_is_400(world, name, q):
    _stack, project_id, _label, who = world
    r = create(who["operator"], name, q)
    assert (r.status, r.body["code"]) == (400, "validation_failed")
    r = create(who["owner"], name, q, project_id)
    assert (r.status, r.body["code"]) == (400, "validation_failed")
    assert [v for v in listed(who["operator"]) if v["project_id"] is None] == []
    v = create(who["operator"], "原本的", "state=READY").body
    bad = {"name": name} if name != "好名字" else {"query": q}
    assert patch(who["operator"], v["id"], **bad).status == 400
    assert by_id(who["operator"], v["id"]) == v


def test_pm4_r10_limits_are_inclusive(world):
    _stack, _project_id, _label, who = world
    r = create(who["operator"], "字" * 60, "q=" + "a" * 1998)
    assert r.status == 201 and len(r.body["name"]) == 60 and len(r.body["query"]) == 2000


@pytest.mark.parametrize("body", [
    {"name": "x"}, {"query": "state=RUNNING"}, {"name": 1, "query": "state=RUNNING"}, {"name": "x", "query": ["state=RUNNING"]},
    {"name": "x", "query": "state=RUNNING", "owner_user_id": "11111111-1111-1111-1111-111111111111"},
    {"name": "x", "query": "state=RUNNING", "project_id": "not-a-uuid"}, ["x"],
])
def test_pm4_r10_malformed_body_is_400(world, body):
    _stack, _project_id, _label, who = world
    assert who["operator"].post(V, body).status == 400
    v = create(who["operator"], "原本的", "state=READY").body
    assert who["operator"].req("PATCH", f"{V}/{v['id']}", {"project_id": None}).status == 400  # a view cannot change kind
    assert who["operator"].req("PATCH", f"{V}/{v['id']}", {}).status == 400


def test_pm4_r10_the_51st_view_of_mine_is_409_with_an_explanation(world):
    _stack, project_id, _label, who = world
    for i in range(50):
        assert create(who["operator"], f"我的 {i + 1}", "state=RUNNING").status == 201, i
    r = create(who["operator"], "第 51 個", "state=RUNNING")
    assert (r.status, r.body["code"]) == (409, "view_limit")
    assert "50" in r.body["message"] and r.body["details"] == {"limit": 50}
    assert len([v for v in listed(who["operator"]) if v["project_id"] is None]) == 50
    # the limit is per person and per kind: someone else, and a shared view, are not affected
    assert create(who["owner"], "owner 的第一個", "state=RUNNING").status == 201
    assert create(who["owner"], "共用不算在我的 50 個", "state=RUNNING", project_id).status == 201
    # freeing one place makes room again
    mine = [v for v in listed(who["operator"]) if v["project_id"] is None]  # the list also holds shared views of the operator's projects
    assert delete(who["operator"], mine[0]["id"]).status == 204
    assert create(who["operator"], "補上", "state=RUNNING").status == 201


def test_pm4_r10_the_21st_shared_view_of_a_project_is_409(world):
    _stack, project_id, _label, who = world
    for i in range(20):
        assert create(who["owner"], f"共用 {i + 1}", "state=RUNNING", project_id).status == 201, i
    r = create(who["owner"], "第 21 個", "state=RUNNING", project_id)
    assert (r.status, r.body["code"]) == (409, "view_limit")
    assert "20" in r.body["message"] and r.body["details"] == {"limit": 20}
    assert create(who["owner"], "我的不受影響", "state=RUNNING").status == 201


def test_pm4_r10_two_requests_for_the_last_free_place_only_one_gets_it(world):
    """Without the lock per list every request counts 19 (or 49) and every one inserts."""
    _stack, project_id, _label, who = world
    for pid, limit in ((project_id, 20), (None, 50)):
        for i in range(limit - 1):
            assert create(who["owner"], f"第 {i + 1} 個", "state=RUNNING", pid).status == 201, i
        with ThreadPoolExecutor(4) as pool:
            racing = [pool.submit(create, who["owner"], f"搶最後一格 {n}", "state=RUNNING", pid) for n in range(4)]
            answers = [f.result(timeout=60) for f in racing]
        assert sorted(r.status for r in answers) == [201, 409, 409, 409], [r.body for r in answers]
        assert all(r.body["code"] == "view_limit" for r in answers if r.status == 409)
        assert len([v for v in listed(who["owner"]) if v["project_id"] == pid]) == limit


def test_views_are_listed_oldest_first(world):
    _stack, _project_id, _label, who = world
    ids = [create(who["operator"], name, "state=RUNNING").body["id"] for name in ("丙", "甲", "乙")]
    assert [v["id"] for v in listed(who["operator"]) if v["project_id"] is None] == ids


def test_views_need_a_login(world):
    stack, _project_id, _label, _who = world
    anon = Client(stack.engine_url)
    assert anon.get(V).status == 401
    assert create(anon, "x").status == 401
    assert patch(anon, str(uuid4()), name="x").status == 401
    assert delete(anon, str(uuid4())).status == 401


# ---------------------------------------------------------------- PM4-R11
def test_pm4_r11_create_update_delete_each_write_one_audit_row(world):
    stack, project_id, _label, who = world
    for c, user, pid in ((who["operator"], "OPERATOR", None), (who["owner"], "OWNER", project_id)):
        actor = f"user:{stack.env[f'CC_{user}_USERNAME']}"
        r = create(c, "稽核", "state=RUNNING", pid)
        vid = r.body["id"]
        assert [(a["actor"], a["action"], a["result"]) for a in audits(vid)] == [(actor, "view.create", "ok")]
        cid = {k.lower(): val for k, val in r.headers.items()}["x-correlation-id"]
        assert audits(vid)[0]["correlation_id"] == cid
        assert patch(c, vid, name="稽核（改名）").status == 200
        assert [a["action"] for a in audits(vid)] == ["view.create", "view.update"]
        assert delete(c, vid).status == 204
        assert [(a["actor"], a["action"], a["result"]) for a in audits(vid)] == [
            (actor, "view.create", "ok"), (actor, "view.update", "ok"), (actor, "view.delete", "ok")]


def test_pm4_r11_refused_writes_leave_no_audit_row(world):
    _stack, project_id, _label, who = world
    before = query("select count(*)::int as n from engine.audit where action like 'view.%%'")[0]["n"]
    made = create(who["owner"], "共用", "state=RUNNING", project_id)
    v = made.body
    assert [(a["action"], a["object"], a["result"]) for a in view_audits_of(made)] == [("view.create", f"view:{v['id']}", "ok")], \
        "precondition: the rows of one request are found by its correlation id"
    refused = [(create(who["operator"], "", "state=RUNNING"), 400),
               (create(who["operator"], "想共用", "state=RUNNING", project_id), 403),
               (create(who["outsider"], "想共用", "state=RUNNING", project_id), 404),
               (patch(who["operator"], v["id"], name="x"), 403),
               (delete(who["operator"], v["id"]), 403),
               (patch(who["outsider"], v["id"], name="x"), 404),
               (delete(who["outsider"], v["id"]), 404),
               (patch(who["owner"], v["id"], query="page=2"), 400)]
    for r, status in refused:
        assert r.status == status, r.body
        # FIX-W7 #8: nothing at all under view.* for the refused request - not for this view, not for any other object
        assert view_audits_of(r) == [], (status, r.body)
    assert [a["action"] for a in audits(v["id"])] == ["view.create"]
    # other suites may write view.* rows at the same time on a shared stack, so only this view's own rows are exact;
    # the total can only have grown by what this test did successfully (one create) or by others
    assert query("select count(*)::int as n from engine.audit where action like 'view.%%'")[0]["n"] >= before + 1
