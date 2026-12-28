"""ADR-0024 import wizard (F5) over the real Engine API: I7-R1 .. I7-R10 and the review fixes RE5-1 .. RE5-12 (FIX-E5)
(development regression, not in the frozen catalog).

Needs the ccs1 stack with packages E3 (board_factory, planning) and E7 (project_creator role, apply_default_grants) merged,
and the ccs4 sandbox GitLab for the steps that read or bind the sandbox repo (steps 2 and 4).
Users: owner = the importer (project_creator); viewer / operator hold no global role; outsider is repo_admin or fleet_admin
where a test says so. Only operator is linked to a Planka identity (scripts/env-up.sh: the Planka admin), so the existing
board tests import as operator. Global roles of these users are saved before each test and restored after it."""
from __future__ import annotations

import json
import ssl
import threading
import uuid
from pathlib import Path
from typing import Any

import httpx
import psycopg
import pytest
from cc_testkit import dbq
from cc_testkit import gitlab as kit
from cc_testkit.dbw import execute
from cc_testkit.fleet import RunnerIdentity, register
from cc_testkit.http import Client
from cc_testkit.stack import Stack, admin, idem

GLOBAL = ("repo_admin", "project_creator", "fleet_admin", "user_admin")
STEP_KEYS = ["repo", "assess", "board", "repository", "grants", "agents", "spec"]
LIST_KEYS = ["backlog", "ready", "running", "waiting", "review", "done"]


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


CONN_OK = [{"name": n, "status": "pass", "detail": "x"} for n in ("secrets", "tls", "token", "project")]


def fake_target(ok: bool, checks: list[dict[str, str]] | None = None) -> str:
    """A repo target of the sandbox connection whose last check passed or failed (never bound, never contacted)."""
    tid = str(uuid.uuid4())
    check = json.dumps({"ok": ok, "checked_at": "2026-12-26T00:00:00+00:00",
                        "checks": checks if checks is not None else [{"name": "tls", "status": "pass" if ok else "fail", "detail": "x"}]})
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
    found: set[str] = set()                # every page: on a long-lived stack one person is a member of more than 200 projects
    cursor: str | None = None
    while True:
        r = c.get("/api/v1/projects" + (f"?cursor={cursor}" if cursor else ""))
        assert r.status == 200, r.body
        found |= {p["id"] for p in r.body["items"]}
        cursor = r.body.get("next_cursor")
        if not cursor:
            return found


def refusal(r: Any) -> tuple[int, str, str, str]:
    """An error answer without what the caller sent in (the board id is echoed back) and the correlation id."""
    details = {k: v for k, v in (r.body.get("details") or {}).items() if k != "board_id"}
    return r.status, r.body.get("code"), r.body.get("message"), json.dumps(details, sort_keys=True)


# ---------------------------------------------------------------- I7-R1
def test_only_project_creator_or_repo_admin_may_start(st: Stack):  # I7-R1, I7-004
    target = fake_target(True)
    pid = st.seed_board(f"I7-R1-{uuid.uuid4().hex[:6]}")["project_id"]
    admin("grant", "--username", username(st, "viewer"), "--project-id", pid, "--role", "viewer")
    for who in ("viewer", "operator"):   # a project viewer / an ordinary operator: no global role
        r = start(st.engine_as(who), target)
        assert r.status == 403, (who, r.body)
        assert st.engine_as(who).get("/api/v1/imports/targets").status == 403
    mine = start(st.engine_as("owner"), target)
    assert mine.status == 201
    for who in ("viewer", "operator"):
        # on a shared stack they may be members of projects that earlier imports made (those they may read); what they
        # never get is an import they have no part in - such as the one the owner just started
        client = st.engine_as(who)
        seen, fleet = client.get("/api/v1/imports").body["items"], "fleet_admin" in client.get("/api/v1/me").body["roles"]
        assert mine.body["id"] not in [i["id"] for i in seen] or fleet, who
        allowed = set(projects_of(client))
        assert all(i["project_id"] in allowed or (fleet and i.get("view") == "fleet_admin") for i in seen), who
    set_roles(st, "outsider", "repo_admin")
    assert start(st.engine_as("outsider"), target).status == 201
    assert start(Client(st.engine_url), target).status == 401


def test_agent_token_cannot_use_the_wizard(st: Stack, tmp_path: Path):  # I7-R1 (contract §3.1: agent token 401/403)
    pid = st.seed_board(f"I7-tok-{uuid.uuid4().hex[:6]}")["project_id"]
    agent = register(tmp_path, "codex-ai01", [pid])
    runner = st.runner(agent["token_file"])
    imp = started(st.engine_as("owner"), fake_target(True))
    assert runner.get("/api/v1/imports").status in (401, 403)
    assert runner.get("/api/v1/imports/targets").status in (401, 403)
    assert start(runner, fake_target(True)).status in (401, 403)
    assert runner.get(f"/api/v1/imports/{imp['id']}").status in (401, 403)
    assert put(runner, imp, "board", {"mode": "create", "name": "x"}).status in (401, 403)


# ---------------------------------------------------------------- I7-R2 / RE5-4
def test_a_new_project_creator_finds_the_target_without_knowing_its_id(st: Stack):  # RE5-4, I7-R2
    """outsider holds only project_creator (no project of its own as owner is needed): the wizard's own choice list."""
    good, bad = fake_target(True), fake_target(False)
    set_roles(st, "outsider", "project_creator")
    c = st.engine_as("outsider")
    r = c.get("/api/v1/imports/targets")
    assert r.status == 200, r.body
    by_path = {t["project_path"]: t for t in r.body["items"]}
    for t in r.body["items"]:
        assert set(t) == {"id", "connection_name", "project_path", "gitlab_project_id", "selectable", "reason", "checked_at"}
    g = by_path[f"cc-import/i7-{good[:8]}"]
    b = by_path[f"cc-import/i7-{bad[:8]}"]
    assert g["selectable"] is True and g["reason"] is None
    assert b["selectable"] is False and "測試連線" in b["reason"]
    imp = started(c, g["id"])   # the id came from the list, not from the test
    assert imp["repo_target"]["id"] == good
    assert start(c, b["id"]).status == 409


def test_only_a_checked_target_can_be_chosen(st: Stack):  # I7-R2, I7-003
    owner = st.engine_as("owner")
    r = start(owner, fake_target(False))
    assert r.status == 409 and r.body["code"] == "target_not_checked", r.body
    assert "測試連線" in r.body["message"]
    assert start(owner, str(uuid.uuid4())).status == 404
    assert owner.post("/api/v1/imports", {"repo_target_id": "nope"}, headers={"Idempotency-Key": idem()}).status == 400
    assert owner.post("/api/v1/imports", {"repo_target_id": fake_target(True)}).status == 400   # Idempotency-Key required


def test_a_repo_without_ci_can_be_imported_and_only_binding_waits(st: Stack):  # I7-R2/R3, ADR-0024 §2.1 (integrator note)
    """測試連線 reached the project but main is unprotected and there is no CI: steps 1-3 and 5-7 go on, step 4 says why not."""
    checks = [*CONN_OK, {"name": "permission", "status": "pass", "detail": "x"}, {"name": "main_protected", "status": "fail", "detail": "x"},
              {"name": "webhook", "status": "fail", "detail": "x"}, {"name": "ci", "status": "fail", "detail": "x"}]
    owner = st.engine_as("owner")
    imp = started(owner, fake_target(False, checks))
    body = make_board(owner, imp)
    s4 = step(body, "repository")
    assert s4["status"] == "blocked" and s4["code"] == "target_not_checked" and "ci" in s4["reason"], s4
    r = put(owner, imp, "repository")
    assert r.status == 409 and r.body["code"] == "target_not_checked"
    assert put(owner, imp, "grants", {"grants": []}).status == 200
    assert put(owner, imp, "spec", {"mode": "self"}).status == 200


def test_a_check_voided_after_start_blocks_binding_and_assessment(st: Stack):  # RE5 table R2/R5: 開始後檢查失效
    owner = st.engine_as("owner")
    tid = fake_target(True)
    imp = started(owner, tid)
    make_board(owner, imp)
    execute("update engine.repo_targets set last_check = null, version = version + 1 where id = :'t';", t=tid)
    r = put(owner, imp, "repository")
    assert r.status == 409 and r.body["code"] == "target_not_checked", r.body
    v = owner.get(f"/api/v1/imports/{imp['id']}").body
    assert step(v, "repository")["status"] == "blocked" and step(v, "repository")["code"] == "target_not_checked"
    r = owner.post(f"/api/v1/imports/{imp['id']}/assess", {})
    assert r.status == 409 and r.body["code"] == "target_not_checked", r.body


def test_start_is_idempotent(st: Stack):  # I7-R9
    owner, target, key = st.engine_as("owner"), fake_target(True), idem()
    a = owner.post("/api/v1/imports", {"repo_target_id": target}, headers={"Idempotency-Key": key})
    b = owner.post("/api/v1/imports", {"repo_target_id": target}, headers={"Idempotency-Key": key})
    assert a.status == b.status == 201 and a.body["id"] == b.body["id"]
    assert [i["id"] for i in owner.get("/api/v1/imports").body["items"]].count(a.body["id"]) == 1


# ---------------------------------------------------------------- I7-R3 / RE5-1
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


SECRET = f"I7-RE5-SECRET-{uuid.uuid4().hex}"


def gitlab_root() -> httpx.Client:
    e = kit.env()
    return httpx.Client(base_url=f"https://127.0.0.1:{e['CC_GITLAB_PORT']}/api/v4", headers={"PRIVATE-TOKEN": e["CC_GITLAB_ROOT_TOKEN"]},
                        verify=ssl.create_default_context(cafile=e["CC_GITLAB_CA_FILE"]), timeout=30)


def ci_with_secret_target(st: Stack) -> str:
    """A new sandbox GitLab project whose CI runs pytest with a password-like argument, the broker a Maintainer of it, added
    as a repo target and checked by a repo_admin."""
    gl = gitlab_root()
    group = gl.get("/groups/cc-sandbox").json()["id"]
    name = f"i7-secret-{uuid.uuid4().hex[:8]}"
    proj = gl.post("/projects", json={"name": name, "path": name, "namespace_id": group, "visibility": "private"}).json()
    ci = f"unit:\n  script:\n    - pytest -q --db-password={SECRET}\n"
    r = gl.post(f"/projects/{proj['id']}/repository/files/.gitlab-ci.yml", json={"branch": "main", "content": ci, "commit_message": "ci"})
    assert r.status_code == 201, r.text[:200]
    broker = gl.get("/users", params={"username": "cc-broker"}).json()[0]["id"]
    gl.post(f"/projects/{proj['id']}/members", json={"user_id": broker, "access_level": 40})
    set_roles(st, "outsider", "repo_admin")
    adm = st.engine_as("outsider")
    conn_id = execute("select id from engine.repo_connections where name = 'sandbox';")[0]
    t = adm.post(f"/api/v1/repo-connections/{conn_id}/targets", {"gitlab_project_id": proj["id"], "project_path": f"cc-sandbox/{name}"})
    assert t.status == 201, t.body
    assert adm.post(f"/api/v1/repo-targets/{t.body['id']}/check", {}).status == 200
    set_roles(st, "outsider")
    return str(t.body["id"])


def test_a_password_in_the_ci_test_command_is_never_stored_or_shown(st: Stack):  # RE5-1
    owner = st.engine_as("owner")
    imp = started(owner, ci_with_secret_target(st))
    r = owner.post(f"/api/v1/imports/{imp['id']}/assess", {})
    assert r.status == 200, r.body
    got = {i["name"]: i for i in r.body["assessment"]["items"]}
    assert got["has_test_command"]["status"] == "pass" and got["has_test_command"]["value"] == "pytest"
    assert SECRET not in json.dumps(r.body, ensure_ascii=False)
    assert SECRET not in json.dumps(owner.get(f"/api/v1/imports/{imp['id']}").body, ensure_ascii=False)
    assert SECRET not in json.dumps(owner.get("/api/v1/imports").body, ensure_ascii=False)
    assert execute("select count(*) from engine.project_imports where assessment::text like '%' || :'s' || '%' "
                   "or steps::text like '%' || :'s' || '%';", s=SECRET) == ["0"]
    assert execute("select count(*) from engine.audit where result like '%' || :'s' || '%';", s=SECRET) == ["0"]


def test_the_read_only_role_sees_no_assessment(st: Stack):  # RE5-1: migration 0026 column grants
    started(st.engine_as("owner"), fake_target(True))
    assert dbq.query("select id, created_by, repo_target_id, project_id, created_at, updated_at from engine.project_imports limit 1")
    for col in ("assessment", "steps", "*"):
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            dbq.query(f"select {col} from engine.project_imports limit 1")  # noqa: S608 - fixed column names


def test_an_older_stored_assessment_is_cleaned_when_shown(st: Stack):  # RE5-1: rows written before the fix
    owner = st.engine_as("owner")
    imp = started(owner, fake_target(True))
    legacy = json.dumps({"complete": True, "checked_at": "2026-12-26T00:00:00+00:00", "error": None, "first_task_suggestion": None,
                         "items": [{"name": "has_test_command", "status": "pass", "detail": f"測試指令：pytest --pw={SECRET}",
                                    "value": f"pytest --pw={SECRET}", "consequence": None}]})
    execute("update engine.project_imports set assessment = :'a'::jsonb where id = :'i';", a=legacy, i=imp["id"])
    body = owner.get(f"/api/v1/imports/{imp['id']}").body
    assert SECRET not in json.dumps(body, ensure_ascii=False)
    assert body["assessment"]["items"][0]["value"] == "pytest"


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


# ---------------------------------------------------------------- I7-R4 / RE5-6 / RE5-10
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
    # the board is private to the Engine's service user: the Planka administrator is not on it and cannot read it
    service = Client(st.planka().base).req("GET", f"/api/boards/{step(first, 'board')['board_id']}",
                                           headers={"X-Api-Key": st.env["CC_PLANKA_SERVICE_API_KEY"]})
    assert service.status == 200
    board = service.body
    assert len(board["included"]["lists"]) >= 6


def planka_board(st: Stack) -> tuple[dict[str, Any], dict[str, str]]:
    """A Planka board with six lists, created by the Planka admin; nobody else is on it yet."""
    pk = st.planka()
    proj = pk.post("/api/projects", {"type": "private", "name": f"I7 existing {uuid.uuid4().hex[:6]}"}).body["item"]
    board = pk.post(f"/api/projects/{proj['id']}/boards", {"name": "I7 existing", "position": 65536}).body["item"]
    lists = {k: pk.post(f"/api/boards/{board['id']}/lists", {"type": "active", "name": k, "position": 65536 * (i + 1)}).body["item"]["id"]
             for i, k in enumerate(LIST_KEYS)}
    return board, lists


def membership(st: Stack, board_id: str, planka_user: str, role: str) -> None:
    """Make `planka_user` a member of the board with this role (adding or changing the membership)."""
    pk = st.planka()
    current = pk.get(f"/api/boards/{board_id}").body["included"].get("boardMemberships") or []
    mine = next((m for m in current if str(m["userId"]) == str(planka_user)), None)
    if mine is None:
        r = pk.post(f"/api/boards/{board_id}/board-memberships", {"userId": planka_user, "role": role})
    else:
        r = pk.req("PATCH", f"/api/board-memberships/{mine['id']}", {"role": role, **({"canComment": True} if role == "viewer" else {})})
    assert r.status == 200, r.body


def test_an_existing_board_needs_an_editor_and_every_refusal_looks_the_same(st: Stack):  # I7-R4, RE5-6
    set_roles(st, "operator", "project_creator")
    op, owner = st.engine_as("operator"), st.engine_as("owner")
    me = execute("select planka_user_id from engine.users where username = :'u';", u=username(st, "operator"))[0]
    board, lists = planka_board(st)
    body = {"mode": "existing", "board_id": board["id"], "list_mapping": lists}
    imp = started(op, fake_target(True))
    # a malformed mapping is 400 before the board is looked at, whatever the board
    assert put(op, imp, "board", {**body, "board_id": "999999999999", "list_mapping": {k: v for k, v in lists.items() if k != "waiting"}}).status == 400
    refusals = []
    refusals.append(refusal(put(op, imp, "board", {**body, "board_id": "999999999999"})))     # no such board
    refusals.append(refusal(put(op, imp, "board", body)))     # the service user is not on the board
    membership(st, board["id"], st.env["CC_PLANKA_SERVICE_USER_ID"], "editor")
    membership(st, board["id"], me, "viewer")
    refusals.append(refusal(put(op, imp, "board", body)))     # the caller can only view it
    owner_imp = started(owner, fake_target(True))
    refusals.append(refusal(put(owner, owner_imp, "board", body)))   # the caller has no Planka identity
    assert len(set(refusals)) == 1 and refusals[0][:2] == (409, "board_not_available"), refusals
    membership(st, board["id"], me, "editor")
    assert put(op, imp, "board", {**body, "list_mapping": {**lists, "done": "1"}}).status == 400   # a list outside the board
    r = put(op, imp, "board", body)
    assert r.status == 200, r.body
    pid = r.body["project_id"]
    assert put(op, imp, "board", body).body["project_id"] == pid
    assert pid in projects_of(op)
    other = started(op, fake_target(True))
    r = put(op, other, "board", body)
    assert r.status == 409 and r.body["code"] == "board_already_bound", r.body


def test_two_imports_racing_for_one_board_get_200_and_409(st: Stack):  # RE5-10
    set_roles(st, "operator", "project_creator")
    me = execute("select planka_user_id from engine.users where username = :'u';", u=username(st, "operator"))[0]
    board, lists = planka_board(st)
    membership(st, board["id"], st.env["CC_PLANKA_SERVICE_USER_ID"], "editor")
    membership(st, board["id"], me, "editor")
    body = {"mode": "existing", "board_id": board["id"], "list_mapping": lists}
    clients = [st.engine_as("operator"), st.engine_as("operator")]
    imps = [started(clients[0], fake_target(True)), started(clients[1], fake_target(True))]
    out: list[Any] = [None, None]
    go = threading.Barrier(2)

    def run(i: int) -> None:
        go.wait()
        out[i] = put(clients[i], imps[i], "board", body)

    threads = [threading.Thread(target=run, args=(i,)) for i in (0, 1)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(60)
    assert sorted(r.status for r in out) == [200, 409], [(r.status, r.body) for r in out]
    assert next(r for r in out if r.status == 409).body["code"] == "board_already_bound"
    assert execute("select count(*) from engine.board_bindings where board_id = :'b';", b=board["id"]) == ["1"]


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
    assert step(r.body, "grants")["status"] == "done" and step(r.body, "grants")["additive_only"] is True
    assert pid in projects_of(st.engine_as("viewer")) and pid in projects_of(st.engine_as("operator"))
    roles = {g["username"]: g["role"] for g in step(r.body, "grants")["grants"]}
    assert roles[username(st, "viewer")] == "viewer" and roles[username(st, "owner")] == "owner"
    for bad in ([{"username": "no-such-user-i7", "role": "viewer"}], [{"username": username(st, "viewer"), "role": "admin"}],
                [{"username": username(st, "owner"), "role": "viewer"}]):
        assert put(owner, imp, "grants", {"grants": bad}).status == 400, bad
    assert put(st.engine_as("operator"), imp, "grants", {"grants": grants}).status == 404   # not their import
    audit = execute("select result from engine.audit where action = 'project.grant' and object = :'o';", o=f"project:{pid}")
    assert any(username(st, "viewer") in a for a in audit)


def test_a_second_owner_and_a_changed_role(st: Stack):  # RE5 table R6: 新增另一位 owner 與改角色
    owner = st.engine_as("owner")
    imp = started(owner, fake_target(True))
    pid = make_board(owner, imp)["project_id"]
    op = username(st, "operator")
    r = put(owner, imp, "grants", {"grants": [{"username": op, "role": "owner"}]})
    assert r.status == 200, r.body
    assert {g["username"]: g["role"] for g in step(r.body, "grants")["grants"]}[op] == "owner"
    assert st.engine_as("operator").get(f"/api/v1/projects/{pid}/repository").body["can_change"] is True   # owner rights work
    r = put(owner, imp, "grants", {"grants": [{"username": op, "role": "viewer"}]})
    assert {g["username"]: g["role"] for g in step(r.body, "grants")["grants"]}[op] == "viewer"
    assert st.engine_as("operator").get(f"/api/v1/projects/{pid}/repository").body["can_change"] is False
    audit = execute("select result from engine.audit where action = 'project.grant' and object = :'o' order by at, id;", o=f"project:{pid}")
    assert f"{op}: - -> owner" in audit and f"{op}: owner -> viewer" in audit
    r = put(owner, imp, "grants", {"grants": []})   # only adds: leaving someone out removes nothing
    assert {g["username"]: g["role"] for g in step(r.body, "grants")["grants"]}[op] == "viewer"


# ---------------------------------------------------------------- I7-R7 / RE5-9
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
    # RE5-9: a disabled agent stays assigned but no longer counts
    cmd = adm.post(f"/api/v1/agents/{rv['agent_id']}/commands", {"command": "disable", "reason": "I7 test"}, headers={"Idempotency-Key": idem()})
    assert cmd.status == 200, cmd.body
    a = step(owner.get(f"/api/v1/imports/{imp['id']}").body, "agents")
    assert a["missing_capabilities"] == ["review", "validation"] and a["hint"]
    assert {x["id"]: x["available"] for x in a["assigned_agents"]} == {dev["agent_id"]: True, rv["agent_id"]: False}
    assert [x["id"] for x in a["available_agents"]] == [dev["agent_id"]]


# ---------------------------------------------------------------- I7-R8 / RE5-7
PLAN_DOC = {"name": "I7 現況", "content_markdown": "# 現況與下一步", "proposal": {"tasks": [
    {"key": "ci", "title": "補 CI", "priority": 1, "capability": "dev", "requirement_ids": ["R1"], "depends_on": []}]}}


def plan_run(runner: RunnerIdentity, request_id: str, exit_code: int = 0) -> None:
    cl = runner.claim()
    assert cl and cl["envelope"]["stage_kind"] == "plan" and cl["envelope"]["proposal_id"] == request_id, cl
    runner.ack(cl)
    path = f"/api/v1/attempts/{cl['attempt_id']}"
    fence = {k: cl[k] for k in ("epoch", "fencing_token")}
    assert runner.c.post(path + "/instructions", fence).status == 200
    r = runner.c.post(path + "/finish", {**fence, "exit_code": exit_code, "head_sha": None, "findings": [PLAN_DOC] if exit_code == 0 else []},
                      headers={"Idempotency-Key": idem()})
    assert r.status == 200, r.body


def only_this_planning_work(request_id: str) -> None:
    """Planning work of new-project ideas (no project) left by other tests would be claimed first by any plan agent:
    mark it failed so this test's agent gets its own request (test stack only)."""
    execute("update engine.project_proposals set status = 'failed', reason = 'i7-test-cleanup' "
            "where status = 'planning' and project_id is null and id <> :'r';", r=request_id)


def test_first_spec_ai_is_done_only_when_a_plan_agent_drafted_it(st: Stack, tmp_path: Path):  # I7-R8, RE5-7, I7-001
    owner = st.engine_as("owner")
    imp = started(owner, fake_target(True))
    assert put(owner, imp, "spec", {"mode": "ai"}).status == 409   # needs the board first
    pid = make_board(owner, imp)["project_id"]
    r = put(owner, imp, "spec", {"mode": "ai", "note": "先看 README"})
    assert r.status == 200, r.body
    s = step(r.body, "spec")
    assert s["status"] == "todo" and s["mode"] == "ai" and s["spec_state"] == "requested" and r.body["complete"] is False
    assert s["plan_agent_available"] is False and "plan" in s["hint"]
    rid = s["request_id"]
    proposer = execute("select u.username from engine.project_proposals p join engine.users u on u.id = p.proposer_id "
                       "where p.id = :'r' and p.project_id = :'p';", r=rid, p=pid)
    assert proposer == [username(st, "owner")], "a real planning request of this project, made by the importer"
    assert step(put(owner, imp, "spec", {"mode": "ai"}).body, "spec")["request_id"] == rid, "asking again does not queue a second draft"
    assert put(owner, imp, "spec", {"mode": "self"}).status == 409   # not while the AI is drafting
    other = st.seed_board(f"I7-R8-{uuid.uuid4().hex[:6]}")["project_id"]
    plan = register(tmp_path, "codex-ai02", [other], ("plan",))
    set_roles(st, "outsider", "fleet_admin")
    assert put(st.engine_as("outsider"), imp, "agents", {"agent_ids": [plan["agent_id"]]}).status == 200
    s = step(owner.get(f"/api/v1/imports/{imp['id']}").body, "spec")
    assert s["plan_agent_available"] is True and s["hint"] is None
    only_this_planning_work(rid)
    plan_run(RunnerIdentity(st, plan), rid)
    done = owner.get(f"/api/v1/imports/{imp['id']}").body
    s = step(done, "spec")
    assert s["status"] == "done" and s["spec_state"] == "drafted" and s["revision_id"], s
    rev = owner.get(f"/api/v1/spec-revisions/{s['revision_id']}").body
    assert rev["author_kind"] == "agent" and rev["status"] == "draft"
    assert execute("select author_agent_id from engine.spec_revisions where id = :'r';", r=s["revision_id"]) == [plan["agent_id"]]


def test_a_failed_draft_can_be_asked_again_or_written_by_hand(st: Stack, tmp_path: Path):  # RE5-7
    owner = st.engine_as("owner")
    imp = started(owner, fake_target(True))
    pid = make_board(owner, imp)["project_id"]
    plan = register(tmp_path, "codex-ai02", [pid], ("plan",))
    rid = step(put(owner, imp, "spec", {"mode": "ai"}).body, "spec")["request_id"]
    only_this_planning_work(rid)
    runner = RunnerIdentity(st, plan)
    for _ in range(3):   # E3: the third failed attempt marks the request failed
        plan_run(runner, rid, exit_code=1)
    s = step(owner.get(f"/api/v1/imports/{imp['id']}").body, "spec")
    assert s["status"] == "todo" and s["spec_state"] == "failed" and "我自己寫" in s["reason"]
    again = step(put(owner, imp, "spec", {"mode": "ai"}).body, "spec")
    assert again["request_id"] != rid and again["spec_state"] == "requested"
    only_this_planning_work(again["request_id"])
    for _ in range(3):
        plan_run(runner, again["request_id"], exit_code=1)
    s = step(put(owner, imp, "spec", {"mode": "self"}).body, "spec")
    assert s["status"] == "done" and s["mode"] == "self"


def test_first_spec_self_is_done(st: Stack):  # I7-R8
    owner = st.engine_as("owner")
    other = started(owner, fake_target(True))
    make_board(owner, other)
    s = step(put(owner, other, "spec", {"mode": "self"}).body, "spec")
    assert s["status"] == "done" and s["mode"] == "self" and s["request_id"] is None
    assert put(owner, other, "spec", {"mode": "later"}).status == 400


# ---------------------------------------------------------------- I7-R9 / I7-001 / I7-002
def test_walk_all_seven_steps_rerun_and_reload(st: Stack, tmp_path: Path):  # I7-R9, I7-002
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
    assert put(owner, imp, "spec", {"mode": "self"}).status == 200   # the AI path: test_first_spec_ai_is_done_only_when_...
    done = owner.get(f"/api/v1/imports/{imp['id']}").body
    assert done["complete"] is True and done["next_step"] is None
    assert all(s["status"] == "done" for s in done["steps"])
    assert execute("select count(*) from engine.projects p join engine.board_bindings b on b.project_id = p.id where p.id = :'p';", p=pid) == ["1"]
    assert execute("select count(*) from engine.project_imports where project_id = :'p';", p=pid) == ["1"]
    assert pid in projects_of(st.engine_as("viewer"))


# ---------------------------------------------------------------- I7-R10 / RE5-3 / RE5-11
def test_list_only_own_imports_repo_admin_sees_all(st: Stack):  # I7-R10
    owner = st.engine_as("owner")
    mine = started(owner, fake_target(True))
    set_roles(st, "operator", "project_creator")
    theirs = started(st.engine_as("operator"), fake_target(True))
    ids = {i["id"] for i in owner.get("/api/v1/imports?limit=100").body["items"]}
    assert mine["id"] in ids and theirs["id"] not in ids
    assert owner.get(f"/api/v1/imports/{theirs['id']}").status == 404
    set_roles(st, "outsider", "repo_admin")
    adm = st.engine_as("outsider")
    ids = {i["id"] for i in adm.get("/api/v1/imports?limit=100").body["items"]}
    assert {mine["id"], theirs["id"]} <= ids
    v = adm.get(f"/api/v1/imports/{theirs['id']}").body
    assert v["created_by"] == username(st, "operator") and v["can_edit"] is False
    assert put(adm, theirs, "board", {"mode": "create", "name": "x"}).status == 403   # sees it, cannot run its steps


def test_the_list_pages_with_a_cursor(st: Stack):  # RE5-11
    set_roles(st, "operator", "project_creator")
    op = st.engine_as("operator")
    made = [started(op, fake_target(True))["id"] for _ in range(5)]
    seen: list[str] = []
    cursor = None
    for _ in range(100):
        page = op.get("/api/v1/imports?limit=2" + (f"&cursor={cursor}" if cursor else ""))
        assert page.status == 200, page.body
        assert len(page.body["items"]) <= 2
        seen += [i["id"] for i in page.body["items"]]
        cursor = page.body["next_cursor"]
        if cursor is None:
            break
    assert len(seen) == len(set(seen)), "no import twice"
    assert set(made) <= set(seen) and [x for x in seen if x in made] == list(reversed(made)), "newest first"
    assert owner_ids_absent(st, seen)
    assert op.get("/api/v1/imports?cursor=not-a-cursor!").status == 400
    assert op.get("/api/v1/imports?limit=0").status == 400 and op.get("/api/v1/imports?limit=101").status == 400


def owner_ids_absent(st: Stack, ids: list[str]) -> bool:
    mine = set(execute("select i.id from engine.project_imports i join engine.users u on u.id = i.created_by where u.username = :'u';",
                       u=username(st, "owner")))
    return not (mine & set(ids))


def test_losing_the_role_hides_the_import_unless_still_on_the_project(st: Stack):  # RE5-3
    owner = st.engine_as("owner")
    bare = started(owner, fake_target(True))
    with_project = started(owner, fake_target(True))
    pid = make_board(owner, with_project)["project_id"]
    set_roles(st, "owner")   # project_creator taken away
    owner = st.engine_as("owner")   # a fresh session: what is checked is the role now, not how the session started
    assert owner.get(f"/api/v1/imports/{bare['id']}").status == 404
    r = owner.get(f"/api/v1/imports/{with_project['id']}")   # still owner of its project
    assert r.status == 200 and r.body["can_edit"] is False
    ids = {i["id"] for i in owner.get("/api/v1/imports?limit=100").body["items"]}
    assert bare["id"] not in ids and with_project["id"] in ids
    execute("delete from engine.project_grants where project_id = :'p' and user_id = (select id from engine.users where username = :'u');",
            p=pid, u=username(st, "owner"))
    assert owner.get(f"/api/v1/imports/{with_project['id']}").status == 404
    assert with_project["id"] not in {i["id"] for i in owner.get("/api/v1/imports?limit=100").body["items"]}


def test_fleet_admin_gets_only_what_step6_needs(st: Stack, tmp_path: Path):  # RE5-3
    owner = st.engine_as("owner")
    imp = started(owner, fake_target(True))
    pid = make_board(owner, imp, "I7 fleet view")["project_id"]
    assert put(owner, imp, "grants", {"grants": [{"username": username(st, "viewer"), "role": "viewer"}]}).status == 200
    set_roles(st, "outsider", "fleet_admin")
    adm = st.engine_as("outsider")
    v = adm.get(f"/api/v1/imports/{imp['id']}")
    assert v.status == 200, v.body
    assert set(v.body) == {"id", "view", "project_id", "project_name", "steps"} and v.body["view"] == "fleet_admin"
    assert v.body["project_id"] == pid and v.body["project_name"] == "I7 fleet view"
    assert [s["key"] for s in v.body["steps"]] == ["agents"]
    text = json.dumps(v.body, ensure_ascii=False)
    assert username(st, "viewer") not in text and "cc-import/" not in text and "assessment" not in text
    dev = register(tmp_path, "codex-ai01", [pid], ("dev",))
    r = put(adm, imp, "agents", {"agent_ids": [dev["agent_id"]]})
    assert r.status == 200 and set(r.body) == {"id", "view", "project_id", "project_name", "steps"}
    assert username(st, "viewer") not in json.dumps(r.body, ensure_ascii=False)
    assert adm.get("/api/v1/imports/" + str(uuid.uuid4())).status == 404
