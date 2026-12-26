import json
import secrets
from uuid import uuid4

import pytest
from cc_testkit.dbw import execute
from cc_testkit.fleet import register
from cc_testkit.http import Client
from cc_testkit.stack import Stack, admin, run_script

API = "/api/v1"
USERS = API + "/users"
RULES = API + "/default-grants"
ME = API + "/me"
PROJECTS = API + "/projects"


def create(c, url, data):
    return c.post(url, data, headers={"Idempotency-Key": uuid4().hex})


def login(stack, name, pw, status=200):
    c = Client(stack.engine_url)
    assert c.post(API + "/auth/login", {"username": name, "password": pw}).status == status
    return c


@pytest.fixture
def case():
    stack = Stack()
    actor = stack.env["CC_OPERATOR_USERNAME"]
    existed = execute("select 1 from engine.user_roles join engine.users on id=user_id where username=:'actor' and role='user_admin'", actor=actor)
    admin("grant", "--username", actor, "--role", "user_admin")
    try:
        c = stack.engine_as("operator")
        name, pw = "u7" + uuid4().hex, secrets.token_hex()
        r = create(c, USERS, {"username": name, "password": pw, "display_name": "U7"})
        assert r.status == 201
        try:
            yield stack, c, name, pw, USERS + "/" + r.body["id"]
        finally:  # m6 includes grants from bind-board and the all-project backfill
            execute("delete from engine.project_grants where user_id=:'uid'", uid=r.body["id"])
    finally:
        if not existed:
            execute("delete from engine.user_roles using engine.users where id=user_id and username=:'actor' and role='user_admin'", actor=actor)


def test_access(case):  # U7-R1 R2 R7 R10
    s, c, name, pw, url = case
    assert create(c, USERS, {"username": uuid4().hex, "password": secrets.token_hex(5)}).status == 400
    assert create(c, USERS, {"username": name.upper(), "password": secrets.token_hex()}).status == 409  # Q5
    pid = s.seed_board(name)["project_id"]
    member = PROJECTS + "/" + pid + "/members/" + url.split("/")[-1]
    assert c.req("PUT", member, {"role": "operator", "expected_version": 1}).status == 200
    u = login(s, name, pw)
    assert pid in [p["id"] for p in u.get(PROJECTS).body["items"]]
    (row,) = c.get(USERS + "?q=" + name).body["items"]
    assert row["project_count"] == 1 and row["last_login_at"] and row["roles"] == []
    assert row["auth_source"] == "local" and not row["disabled"] and row["display_name"] == "U7"
    assert "hash" not in str(row)
    assert c.req("DELETE", member, {"expected_version": 2}).status == 200
    assert u.get(ME).status == 401
    u = login(s, name, pw)
    assert c.req("PATCH", url, {"disabled": True, "expected_version": 3}).status == 200
    assert u.get(ME).status == 401
    login(s, name, pw, 401)
    assert c.req("PATCH", url, {"disabled": False, "expected_version": 4}).status == 200
    u = login(s, name, pw)
    for n, method in enumerate(["PUT", "DELETE"], 5):
        assert c.req(method, url + "/roles/project_creator", {"expected_version": n}).status == 200
    assert u.get(ME).status == 401
    uid = url.split("/")[-1]
    audits = [
        json.loads(line)
        for line in execute(
            "select row_to_json(a) from engine.audit a where object in (:'account',:'member') order by id",
            account="user:" + uid,
            member=f"project:{pid}:user:{uid}",
        )
    ]
    assert [a["action"] for a in audits] == ["user.create", "project.grant", "project.revoke", "user.disabled", "user.disabled", "role.grant", "role.revoke"]
    assert all(a["actor"] == "user:" + s.env["CC_OPERATOR_USERNAME"] and a["correlation_id"] and a["at"] for a in audits)
    assert all(set(json.loads(a["result"])) == {"before", "after"} for a in audits)
    assert json.loads(audits[2]["result"]) == {"before": "operator", "after": None}
    assert pw not in str(audits)


def test_reset(case):  # U7-R3 R11
    s, c, name, pw, url = case
    old = login(s, name, pw)
    r = c.post(url + "/reset-password", {"expected_version": 1})
    assert r.status == 200 and old.get(ME).status == 401
    temp = r.body["temporary_password"]
    assert c.post(url + "/reset-password", {"expected_version": 1}).status == 409
    u = login(s, name, temp)
    assert u.get(ME).body["must_change_password"] and temp not in str(u.get(ME).body)
    for path in [PROJECTS, USERS]:
        denied = u.get(path)
        assert denied.status == 403 and denied.body["code"] == "password_change_required"
    new = secrets.token_hex()
    for current, replacement, status in [(pw, new, 403), (temp, temp, 400), (temp, secrets.token_hex(5), 400)]:
        change = {"expected_version": 2, "current_password": current, "new_password": replacement}
        assert u.post(API + "/auth/change-password", change).status == status
        assert u.get(ME).body["must_change_password"]
    assert u.post(API + "/auth/change-password", {"expected_version": 2, "current_password": temp, "new_password": new}).status == 200
    assert u.get(PROJECTS).status == 200
    login(s, name, temp, 401)
    actor = "user:" + s.env["CC_OPERATOR_USERNAME"]
    rows = execute("select row_to_json(a) from engine.audit a where object=:'obj' order by id", obj="user:" + url.split("/")[-1])
    assert all(value not in str(rows) for value in [pw, temp, new])
    audits = [json.loads(line) for line in rows]
    assert [a["action"] for a in audits] == ["user.create", "user.reset_password", "user.change_password"]
    assert [a["actor"] for a in audits] == [actor, actor, "user:" + name]
    assert all(a["correlation_id"] and a["at"] and set(json.loads(a["result"])) == {"before", "after"} for a in audits)


def test_permissions(case, tmp_path):  # U7-R4 R5 R6
    s, c, name, _, url = case
    pid = s.seed_board(name)["project_id"]
    other = s.seed_board(name + "b")["project_id"]
    admin("grant", "--username", s.env["CC_OWNER_USERNAME"], "--project-id", pid, "--role", "owner")
    admin("grant", "--username", s.env["CC_VIEWER_USERNAME"], "--project-id", pid, "--role", "viewer")
    owner = s.engine_as("owner")
    members = f"{PROJECTS}/{pid}/members"
    assert owner.get(USERS).status == 403
    lookup = members + "?username="
    for miss in [name[:-1], name.upper(), ""]:
        assert owner.get(lookup + miss).body == {"items": []}
    assert owner.get(lookup.replace(pid, other) + name).status in (403, 404)
    (found,) = owner.get(lookup + name).body["items"]
    assert found == {"user_id": found["user_id"], "username": name, "display_name": "U7", "version": 1, "role": None}
    member = members + "/" + found["user_id"]
    runner = s.runner(register(tmp_path, "codex-ai01", [pid])["token_file"])
    for client, codes in [(s.engine_as("viewer"), (403,)), (runner, (401, 403))]:
        for path, methods in [
            (USERS, "GET POST"),
            (url, "PATCH"),
            (url + "/reset-password", "POST"),
            (url + "/roles/user_admin", "PUT DELETE"),
            (RULES, "GET POST DELETE"),
            (RULES + "/apply", "POST"),
            (members, "GET"),
            (lookup + name, "GET"),
            (member, "GET PUT DELETE"),
        ]:
            for method in methods.split():
                assert client.req(method, path, {}).status in codes
    assert owner.req("PUT", member, {"expected_version": found["version"], "role": "viewer"}).status == 200
    assert owner.get(lookup + name).body == {"items": [{**found, "role": "viewer", "version": 2}]}
    assert owner.get(member.replace(pid, other)).status in (403, 404)
    assert owner.req("PUT", member.replace(pid, other), {"expected_version": 2, "role": "owner"}).status in (403, 404)
    (sole,) = [r for r in owner.get(members).body["items"] if r["role"] == "owner"]
    assert owner.req("DELETE", members + "/" + sole["user_id"], {"expected_version": sole["version"]}).status == 409
    assert owner.req("PUT", member, {"expected_version": 2, "role": "owner"}).status == 200
    assert c.req("PATCH", url, {"expected_version": 3, "disabled": True}).status == 200
    demote = {"expected_version": sole["version"], "role": "viewer"}
    assert owner.req("PUT", members + "/" + sole["user_id"], demote).body["code"] == "last_owner"
    me = c.get(ME).body
    own = USERS + "/" + me["id"]
    for method, path, extra in [("DELETE", "/roles/user_admin", {}), ("PUT", "/roles/repo_admin", {}), ("PATCH", "", {"disabled": True})]:
        assert c.req(method, own + path, {"expected_version": me["version"], **extra}).status in (403, 409)


def test_defaults(case):  # U7-R8 R11
    s, c, name, pw, url = case
    uid = url.split("/")[-1]
    old = s.seed_board(name)["project_id"]
    data = {"user_id": uid, "role": "viewer"}
    created = create(c, RULES, data)
    assert created.status == 201
    try:
        pid = s.seed_board(name + "new")["project_id"]
        u = login(s, name, pw)
        assert pid in [p["id"] for p in u.get(PROJECTS).body["items"]]
        assert create(c, RULES + "/apply", {"confirm": False}).status == 400
        key = {"Idempotency-Key": uuid4().hex}
        r = c.post(RULES + "/apply", {"confirm": True}, headers=key)
        assert r.status == 200 and r.body["added"] > 0
        assert c.post(RULES + "/apply", {"confirm": True}, headers=key).body == r.body
        cid = {k.lower(): v for k, v in r.headers.items()}["x-correlation-id"]
        assert execute("select count(*) from engine.audit where correlation_id=:'cid' and action='default_grants.apply'", cid=cid) == ["1"]
        assert execute("select count(*) from engine.project_grants where user_id=:'u' and project_id in (:'a',:'b')", u=uid, a=pid, b=old) == ["2"]
        assert create(c, RULES + "/apply", {"confirm": True}).body["added"] == 0
    finally:
        assert c.req("DELETE", RULES, {"user_id": uid}, headers={"Idempotency-Key": uuid4().hex}).status == 200

    rows = execute("select row_to_json(a) from engine.audit a where object=:'obj' order by id", obj="default_grant:" + created.body["id"])
    audits = [json.loads(line) for line in rows]
    assert [a["action"] for a in audits] == ["default_grant.create", "default_grant.delete"]
    assert all(a["actor"] == "user:" + s.env["CC_OPERATOR_USERNAME"] and a["correlation_id"] and a["at"] for a in audits)
    assert [json.loads(a["result"]) for a in audits] == [
        {"before": None, "after": created.body}, {"before": created.body, "after": None}
    ]


def test_ad_and_pages(case):  # U7-R9 R10
    _, c, name, _, _ = case
    prefix = "ad" + name
    execute("insert into engine.users(username,auth_source) select :'prefix'||i,'ad' from generate_series(1,51) i", prefix=prefix)
    first, second = [c.get(f"{USERS}?q={prefix}&page={n}").body["items"] for n in (1, 2)]
    assert len(first) == 50 and len(second) == 1 and len({r["id"] for r in first + second}) == 51
    assert all(r["auth_source"] == "ad" and "hash" not in str(r) for r in first + second)
    url = USERS + "/" + second[0]["id"]
    assert c.post(url + "/reset-password", {"expected_version": 1}).status == 409
    assert c.req("PATCH", url, {"expected_version": 1, "disabled": True}).status == 200


def test_last_admin_cli():  # U7-R6 m1
    query = "select username from engine.users join engine.user_roles on id=user_id where role='user_admin' and not disabled"
    existing = execute(query)
    assert len(existing) <= 1, "requires isolated test stack with at most one active user_admin"
    name = existing[0] if existing else Stack().env["CC_OPERATOR_USERNAME"]
    if not existing:
        admin("grant", "--username", name, "--role", "user_admin")
    try:
        assert execute(query) == [name]
        result = run_script("engine-admin.sh", "revoke", "--username", name, "--role", "user_admin")
        assert result.returncode == 2 and "cannot remove the last active user administrator" in result.stderr
        assert execute(query) == [name]
    finally:
        if not existing:
            execute("delete from engine.user_roles using engine.users where id=user_id and username=:'name' and role='user_admin'", name=name)


def test_search_and_replay(case):  # U7-R1 R10 R11 M1 m5 Q5
    _, c, name, _, _ = case
    key = {"Idempotency-Key": uuid4().hex}
    display, email = "Display" + uuid4().hex, uuid4().hex + "@example.test"
    data = {"username": name + "x", "display_name": display, "email": email}
    first = c.post(USERS, {**data, "password": secrets.token_hex()}, headers=key)
    assert first.status == 201
    replay = c.post(USERS, {**data, "password": secrets.token_hex()}, headers=key)
    assert replay.status == 201 and replay.body == first.body
    for term in [display.lower(), email.split("@")[0]]:
        assert [r["id"] for r in c.get(USERS + "?q=" + term).body["items"]] == [first.body["id"]]
    (audit,) = execute("select result from engine.audit where object=:'obj' and action='user.create'", obj="user:" + first.body["id"])
    assert json.loads(audit)["after"] == {"username": data["username"], "display_name": display}
