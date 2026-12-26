"""ADR-0024 import wizard (F5) over the real Engine API: I7-R1 .. I7-R10 (development regression, not in the frozen catalog).

Needs the ccs1 stack with packages E3 (board_factory, planning) and E7 (project_creator role, apply_default_grants) merged,
and the ccs4 sandbox GitLab for the steps that read or bind the sandbox repo (steps 2 and 4).
Users: owner = the importer (project_creator); viewer / operator hold no global role; outsider is repo_admin or fleet_admin
where a test says so. Global roles of these users are saved before each test and restored after it."""
from __future__ import annotations

import json
import uuid
from pathlib import Path
from typing import Any

import pytest
from cc_testkit.dbw import execute
from cc_testkit.fleet import register
from cc_testkit.http import Client
from cc_testkit.stack import Stack, admin, idem

GLOBAL = ("repo_admin", "project_creator", "fleet_admin", "user_admin")
STEP_KEYS = ["repo", "assess", "board", "repository", "grants", "agents", "spec"]


# ---------------------------------------------------------------- fixtures
def username(st: Stack, who: str) -> str:
    return st.env[f"CC_{who.upper()}_USERNAME"]


def set_roles(st: Stack, who: str, *roles: str) -> None:
    u = username(st, who)
    execute("delete from engine.user_roles where user_id = (select id from engine.users where username = :'u') "
            "and role in ('repo_admin', 'project_creator', 'fleet_admin', 'user_admin');", u=u)
    for r in roles:
        execute("insert into engine.user_roles (user_id, role) select id, :'r' from engine.users where username = :'u' on conflict do nothing;",
                u=u, r=r)


@pytest.fixture()
def st():
    s = Stack()
    who = ("owner", "operator", "viewer", "outsider")
    saved = {w: execute("select role from engine.user_roles r join engine.users u on u.id = r.user_id where u.username = :'u';",
                        u=username(s, w)) for w in who}
    for w in who:
        set_roles(s, w)
    set_roles(s, "owner", "project_creator")
    yield s
    for w in who:
        set_roles(s, w, *[r for r in saved[w] if r in GLOBAL])


def fake_target(ok: bool) -> str:
    """A repo target of the sandbox connection whose last check passed or failed (never bound, never contacted)."""
    tid = str(uuid.uuid4())
    check = json.dumps({"ok": ok, "checked_at": "2026-12-26T00:00:00+00:00",
                        "checks": [{"name": "tls", "status": "pass" if ok else "fail", "detail": "x"}]})
    execute("""insert into engine.repo_targets (id, connection_id, gitlab_project_id, project_path, mirror_key, last_check, created_by)
               select :'id', c.id, (floor(random() * 1000000000) + 100000)::int, :'path', :'mk', :'chk'::jsonb, 'test'
               from engine.repo_connections c where c.name = 'sandbox';""",
            id=tid, path=f"cc-import/i7-{tid[:8]}", mk=f"gl-{tid}", chk=check)
    return tid


def sandbox_target(st: Stack) -> str:
    """The sandbox GitLab project as a target, its 測試連線 run (and passed) just now by a repo_admin."""
    tid = execute("""select t.id from engine.repo_targets t join engine.repo_connections c on c.id = t.connection_id
                     where c.name = 'sandbox' and t.project_path = 'cc-sandbox/app' order by t.created_at limit 1;""")[0]
    set_roles(st, "outsider", "repo_admin")
    r = st.engine_as("outsider").post(f"/api/v1/repo-targets/{tid}/check", {})
    assert r.status == 200 and r.body["ok"] is True, r.body
    set_roles(st, "outsider")
    return tid


def start(c: Client, target: str) -> Any:
    return c.post("/api/v1/imports", {"repo_target_id": target}, headers={"Idempotency-Key": idem()})


def started(c: Client, target: str) -> dict[str, Any]:
    r = start(c, target)
    assert r.status == 201, r.body
    return dict(r.body)


def step(body: dict[str, Any], key: str) -> dict[str, Any]:
    return next(s for s in body["steps"] if s["key"] == key)


def put(c: Client, imp: dict[str, Any], what: str, body: Any = None) -> Any:
    return c.req("PUT", f"/api/v1/imports/{imp['id']}/{what}", body)


def make_board(c: Client, imp: dict[str, Any], name: str = "") -> dict[str, Any]:
    r = put(c, imp, "board", {"mode": "create", "name": name or f"I7 {uuid.uuid4().hex[:6]}"})
    assert r.status == 200, r.body
    return dict(r.body)


def projects_of(c: Client) -> set[str]:
    r = c.get("/api/v1/projects")
    assert r.status == 200, r.body
    return {p["id"] for p in r.body["items"]}


# ---------------------------------------------------------------- I7-R1
def test_only_project_creator_or_repo_admin_may_start(st: Stack):  # I7-R1, I7-004
    target = fake_target(True)
    pid = st.seed_board(f"I7-R1-{uuid.uuid4().hex[:6]}")["project_id"]
    admin("grant", "--username", username(st, "viewer"), "--project-id", pid, "--role", "viewer")
    for who in ("viewer", "operator"):   # a project viewer / an ordinary operator: no global role
        r = start(st.engine_as(who), target)
        assert r.status == 403, (who, r.body)
        assert st.engine_as(who).get("/api/v1/imports").body["items"] == []
    assert start(st.engine_as("owner"), target).status == 201
    set_roles(st, "outsider", "repo_admin")
    assert start(st.engine_as("outsider"), target).status == 201
    assert start(Client(st.engine_url), target).status == 401


def test_agent_token_cannot_use_the_wizard(st: Stack, tmp_path: Path):  # I7-R1 (contract §3.1: agent token 401/403)
    pid = st.seed_board(f"I7-tok-{uuid.uuid4().hex[:6]}")["project_id"]
    agent = register(tmp_path, "codex-ai01", [pid])
    runner = st.runner(agent["token_file"])
    imp = started(st.engine_as("owner"), fake_target(True))
    assert runner.get("/api/v1/imports").status in (401, 403)
    assert start(runner, fake_target(True)).status in (401, 403)
    assert runner.get(f"/api/v1/imports/{imp['id']}").status in (401, 403)
    assert put(runner, imp, "board", {"mode": "create", "name": "x"}).status in (401, 403)


# ---------------------------------------------------------------- I7-R2
def test_only_a_checked_target_can_be_chosen(st: Stack):  # I7-R2, I7-003
    owner = st.engine_as("owner")
    r = start(owner, fake_target(False))
    assert r.status == 409 and r.body["code"] == "target_not_checked", r.body
    assert "測試連線" in r.body["message"]
    assert start(owner, str(uuid.uuid4())).status == 404
    assert owner.post("/api/v1/imports", {"repo_target_id": "nope"}, headers={"Idempotency-Key": idem()}).status == 400
    assert owner.post("/api/v1/imports", {"repo_target_id": fake_target(True)}).status == 400   # Idempotency-Key required


def test_start_is_idempotent(st: Stack):  # I7-R9
    owner, target, key = st.engine_as("owner"), fake_target(True), idem()
    a = owner.post("/api/v1/imports", {"repo_target_id": target}, headers={"Idempotency-Key": key})
    b = owner.post("/api/v1/imports", {"repo_target_id": target}, headers={"Idempotency-Key": key})
    assert a.status == b.status == 201 and a.body["id"] == b.body["id"]
    assert [i["id"] for i in owner.get("/api/v1/imports").body["items"]].count(a.body["id"]) == 1


# ---------------------------------------------------------------- I7-R3
def test_assessment_reports_each_item_and_does_not_block(st: Stack):  # I7-R3, I7-003
    owner = st.engine_as("owner")
    imp = started(owner, sandbox_target(st))
    r = owner.post(f"/api/v1/imports/{imp['id']}/assess", {})
    assert r.status == 200, r.body
    a = r.body["assessment"]
    assert a["complete"] is True
    assert [i["name"] for i in a["items"]] == ["has_main", "main_protected", "has_ci", "has_test_command", "repo_size", "open_mrs"]
    for i in a["items"]:
        assert i["status"] in ("pass", "fail", "warn", "unknown") and i["detail"]
        assert (i["consequence"] is not None) == (i["status"] in ("fail", "warn")), i
    got = {i["name"]: i["status"] for i in a["items"]}
    assert got["has_main"] == "pass" and got["main_protected"] == "pass" and got["has_ci"] == "pass"   # the sandbox seed
    assert step(r.body, "assess")["status"] == "done" and step(r.body, "board")["status"] == "todo"


def test_an_unassessable_repo_stays_todo_and_never_blocks(st: Stack):  # I7-R3, I7-R9
    """A target whose GitLab project the broker cannot see: the result is incomplete, the step stays todo with the reason,
    and the next step is still open. (No CI / unprotected main item by item: unit tests I7-R3 with a fake GitLab.)"""
    owner = st.engine_as("owner")
    imp = started(owner, fake_target(True))
    r = owner.post(f"/api/v1/imports/{imp['id']}/assess", {})
    assert r.status == 200, r.body
    assert r.body["assessment"]["complete"] is False
    assert step(r.body, "assess")["status"] == "todo" and step(r.body, "assess")["reason"]
    assert step(r.body, "board")["status"] == "todo"
    assert make_board(owner, imp)["project_id"]


# ---------------------------------------------------------------- I7-R4
def test_board_is_created_once_with_six_columns(st: Stack):  # I7-R4, I7-002
    owner = st.engine_as("owner")
    imp = started(owner, fake_target(True))
    first = make_board(owner, imp, "I7 匯入看板")
    pid = first["project_id"]
    assert pid and step(first, "board")["status"] == "done"
    again = make_board(owner, imp, "another name")
    assert again["project_id"] == pid
    mapping = json.loads(execute("select list_mapping from engine.board_bindings where project_id = :'p';", p=pid)[0])
    assert set(mapping) == {"backlog", "ready", "running", "waiting", "review", "done"}
    assert execute("select count(*) from engine.board_bindings where project_id = :'p';", p=pid) == ["1"]
    assert pid in projects_of(owner)
    assert execute("select role from engine.project_grants g join engine.users u on u.id = g.user_id "
                   "where g.project_id = :'p' and u.username = :'u';", p=pid, u=username(st, "owner")) == ["owner"]
    board = st.planka().get(f"/api/boards/{step(first, 'board')['board_id']}").body
    assert len(board["included"]["lists"]) >= 6


def test_an_existing_board_can_be_chosen(st: Stack):  # I7-R4
    owner, pk = st.engine_as("owner"), st.planka()
    proj = pk.post("/api/projects", {"type": "private", "name": f"I7 existing {uuid.uuid4().hex[:6]}"}).body["item"]
    board = pk.post(f"/api/projects/{proj['id']}/boards", {"name": "I7 existing", "position": 65536}).body["item"]
    keys = ["backlog", "ready", "running", "waiting", "review", "done"]
    lists = {k: pk.post(f"/api/boards/{board['id']}/lists", {"type": "active", "name": k, "position": 65536 * (i + 1)}).body["item"]["id"]
             for i, k in enumerate(keys)}
    imp = started(owner, fake_target(True))
    body = {"mode": "existing", "board_id": board["id"], "list_mapping": lists}
    r = put(owner, imp, "board", body)
    assert r.status == 409 and r.body["code"] == "board_not_visible", r.body   # the service user is not on the board yet
    pk.post(f"/api/boards/{board['id']}/board-memberships", {"userId": st.env["CC_PLANKA_SERVICE_USER_ID"], "role": "editor"})
    assert put(owner, imp, "board", {**body, "list_mapping": {k: v for k, v in lists.items() if k != "waiting"}}).status == 400
    r = put(owner, imp, "board", body)
    assert r.status == 200, r.body
    pid = r.body["project_id"]
    assert put(owner, imp, "board", body).body["project_id"] == pid
    assert pid in projects_of(owner)
    other = started(owner, fake_target(True))
    r = put(owner, other, "board", body)
    assert r.status == 409 and r.body["code"] == "board_already_bound", r.body


# ---------------------------------------------------------------- I7-R5
def test_repository_step_equals_the_repository_page(st: Stack):  # I7-R5
    owner = st.engine_as("owner")
    target = sandbox_target(st)
    imp = started(owner, target)
    assert step(imp, "repository")["status"] == "blocked"
    assert put(owner, imp, "repository").status == 409
    pid = make_board(owner, imp)["project_id"]
    r = put(owner, imp, "repository")
    assert r.status == 200, r.body
    assert step(r.body, "repository")["status"] == "done"
    view = owner.get(f"/api/v1/projects/{pid}/repository").body
    assert view["repo_binding"] == "gitlab" and view["target"]["id"] == target and view["target"]["check_ok"] is True
    assert put(owner, imp, "repository").status == 200   # re-run: same binding, nothing changes
    assert owner.get(f"/api/v1/projects/{pid}/repository").body == view
    assert execute("select count(*) from engine.audit where action = 'project.repo_bind' and object = :'o';", o=f"project:{pid}") == ["1"]


# ---------------------------------------------------------------- I7-R6
def test_grants_take_effect(st: Stack):  # I7-R6
    owner = st.engine_as("owner")
    imp = started(owner, fake_target(True))
    pid = make_board(owner, imp)["project_id"]
    assert pid not in projects_of(st.engine_as("viewer"))
    grants = [{"username": username(st, "viewer"), "role": "viewer"}, {"username": username(st, "operator"), "role": "operator"}]
    r = put(owner, imp, "grants", {"grants": grants})
    assert r.status == 200, r.body
    assert step(r.body, "grants")["status"] == "done"
    assert pid in projects_of(st.engine_as("viewer")) and pid in projects_of(st.engine_as("operator"))
    roles = {g["username"]: g["role"] for g in step(r.body, "grants")["grants"]}
    assert roles[username(st, "viewer")] == "viewer" and roles[username(st, "owner")] == "owner"
    for bad in ([{"username": "no-such-user-i7", "role": "viewer"}], [{"username": username(st, "viewer"), "role": "admin"}],
                [{"username": username(st, "owner"), "role": "viewer"}]):
        assert put(owner, imp, "grants", {"grants": bad}).status == 400, bad
    assert put(st.engine_as("operator"), imp, "grants", {"grants": grants}).status == 404   # not their import
    audit = execute("select result from engine.audit where action = 'project.grant' and object = :'o';", o=f"project:{pid}")
    assert any(username(st, "viewer") in a for a in audit)


# ---------------------------------------------------------------- I7-R7
def test_agents_step_needs_fleet_admin_and_the_rest_goes_on(st: Stack, tmp_path: Path):  # I7-R7, I7-004
    owner = st.engine_as("owner")
    imp = started(owner, fake_target(True))
    pid = make_board(owner, imp)["project_id"]
    other = st.seed_board(f"I7-R7-{uuid.uuid4().hex[:6]}")["project_id"]
    dev = register(tmp_path, "codex-ai01", [other], ("dev",))
    r = put(owner, imp, "agents", {"agent_ids": [dev["agent_id"]]})
    assert r.status == 403, r.body
    v = owner.get(f"/api/v1/imports/{imp['id']}").body
    a = step(v, "agents")
    assert a["status"] == "blocked" and a["code"] == "needs_fleet_admin" and "請管理員完成" in a["reason"]
    assert put(owner, imp, "spec", {"mode": "self"}).status == 200   # other steps can be done meanwhile
    assert put(owner, imp, "grants", {"grants": []}).status == 200
    set_roles(st, "outsider", "fleet_admin")
    adm = st.engine_as("outsider")
    r = put(adm, imp, "agents", {"agent_ids": [dev["agent_id"]]})
    assert r.status == 200, r.body
    a = step(r.body, "agents")
    assert a["status"] == "done" and a["missing_capabilities"] == ["review", "validation"] and a["hint"]
    rv = register(tmp_path, "claude-ai01", [other], ("review", "validation"))
    a = step(put(adm, imp, "agents", {"agent_ids": [rv["agent_id"]]}).body, "agents")
    assert a["missing_capabilities"] == [] and a["hint"] is None
    assert execute("select count(*) from engine.agent_projects where project_id = :'p';", p=pid) == ["2"]
    assert put(adm, imp, "agents", {"agent_ids": [str(uuid.uuid4())]}).status == 400


# ---------------------------------------------------------------- I7-R8
def test_first_spec_ai_or_self(st: Stack):  # I7-R8, I7-001
    owner = st.engine_as("owner")
    imp = started(owner, fake_target(True))
    assert put(owner, imp, "spec", {"mode": "ai"}).status == 409   # needs the board first
    make_board(owner, imp)
    r = put(owner, imp, "spec", {"mode": "ai", "note": "先看 README"})
    assert r.status == 200, r.body
    s = step(r.body, "spec")
    assert s["status"] == "done" and s["mode"] == "ai" and s["request_id"]
    again = step(put(owner, imp, "spec", {"mode": "ai"}).body, "spec")
    assert again["request_id"] == s["request_id"], "asking again does not queue a second draft"
    other = started(owner, fake_target(True))
    make_board(owner, other)
    s = step(put(owner, other, "spec", {"mode": "self"}).body, "spec")
    assert s["status"] == "done" and s["mode"] == "self" and s["request_id"] is None
    assert put(owner, other, "spec", {"mode": "later"}).status == 400


# ---------------------------------------------------------------- I7-R9 / I7-001 / I7-002
def test_walk_all_seven_steps_rerun_and_reload(st: Stack, tmp_path: Path):  # I7-R9, I7-001, I7-002
    owner = st.engine_as("owner")
    imp = started(owner, sandbox_target(st))
    assert [s["key"] for s in imp["steps"]] == STEP_KEYS
    assert [s["status"] for s in imp["steps"]] == ["done", "todo", "todo", "blocked", "blocked", "blocked", "blocked"]
    for s in imp["steps"]:
        assert (s["reason"] is None) == (s["status"] == "done"), s
    assert owner.post(f"/api/v1/imports/{imp['id']}/assess", {}).status == 200
    pid = make_board(owner, imp)["project_id"]
    assert put(owner, imp, "repository").status == 200
    assert put(owner, imp, "grants", {"grants": [{"username": username(st, "viewer"), "role": "viewer"}]}).status == 200
    reloaded = st.engine_as("owner").get(f"/api/v1/imports/{imp['id']}").body   # a new session, as after a page reload
    assert [s["status"] for s in reloaded["steps"]] == ["done", "done", "done", "done", "done", "blocked", "todo"]
    assert reloaded["next_step"] == 6 and reloaded["complete"] is False
    # every step again: nothing is created twice
    assert owner.post(f"/api/v1/imports/{imp['id']}/assess", {}).status == 200
    assert make_board(owner, imp)["project_id"] == pid
    assert put(owner, imp, "repository").status == 200
    assert put(owner, imp, "grants", {"grants": [{"username": username(st, "viewer"), "role": "viewer"}]}).status == 200
    set_roles(st, "outsider", "fleet_admin")
    agents = [register(tmp_path, u, [pid], caps)["agent_id"] for u, caps in
              (("codex-ai01", ("dev",)), ("claude-ai01", ("review",)), ("codex-ai02", ("validation",)))]
    assert put(st.engine_as("outsider"), imp, "agents", {"agent_ids": agents}).status == 200
    assert put(owner, imp, "spec", {"mode": "ai"}).status == 200
    done = owner.get(f"/api/v1/imports/{imp['id']}").body
    assert done["complete"] is True and done["next_step"] is None
    assert all(s["status"] == "done" for s in done["steps"])
    assert execute("select count(*) from engine.projects p join engine.board_bindings b on b.project_id = p.id where p.id = :'p';", p=pid) == ["1"]
    assert execute("select count(*) from engine.project_imports where project_id = :'p';", p=pid) == ["1"]
    assert pid in projects_of(st.engine_as("viewer"))


# ---------------------------------------------------------------- I7-R10
def test_list_only_own_imports_repo_admin_sees_all(st: Stack):  # I7-R10
    owner = st.engine_as("owner")
    mine = started(owner, fake_target(True))
    set_roles(st, "operator", "project_creator")
    theirs = started(st.engine_as("operator"), fake_target(True))
    ids = {i["id"] for i in owner.get("/api/v1/imports").body["items"]}
    assert mine["id"] in ids and theirs["id"] not in ids
    assert owner.get(f"/api/v1/imports/{theirs['id']}").status == 404
    set_roles(st, "outsider", "repo_admin")
    adm = st.engine_as("outsider")
    ids = {i["id"] for i in adm.get("/api/v1/imports").body["items"]}
    assert {mine["id"], theirs["id"]} <= ids
    v = adm.get(f"/api/v1/imports/{theirs['id']}").body
    assert v["created_by"] == username(st, "operator") and v["can_edit"] is False
    assert put(adm, theirs, "board", {"mode": "create", "name": "x"}).status == 403   # sees it, cannot run its steps
