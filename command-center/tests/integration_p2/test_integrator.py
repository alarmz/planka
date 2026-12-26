"""Integrator fixes after the reviews of phase 2 (P2-RE4 #10 / P2-VA #1, P2-RW7 major-1, P2-RW3 #8). ccs1 test stack."""
import secrets
from uuid import uuid4

import pytest
from cc_testkit.dbw import execute
from cc_testkit.http import Client
from cc_testkit.stack import Stack, admin

API = "/api/v1"


def key() -> dict[str, str]:
    return {"Idempotency-Key": uuid4().hex}


@pytest.fixture
def st() -> Stack:
    return Stack()


@pytest.fixture
def newcomer(st: Stack):
    """A fresh account with no grant and no role (what a first AD login looks like), made by the stack's user administrator."""
    boss = Client(st.engine_url)
    assert boss.post(API + "/auth/login", {"username": st.env["CC_USERADMIN_USERNAME"], "password": st.env["CC_USERADMIN_PASSWORD"]}).status == 200
    name, pw = "p2i" + uuid4().hex, secrets.token_hex()
    made = boss.post(API + "/users", {"username": name, "password": pw}, headers=key())
    assert made.status == 201, made.body
    c = Client(st.engine_url)
    assert c.post(API + "/auth/login", {"username": name, "password": pw}).status == 200
    try:
        yield c, name, made.body["id"]
    finally:
        execute("delete from engine.project_grants where user_id=:'u'", u=made.body["id"])
        execute("update engine.users set disabled = true where id=:'u'", u=made.body["id"])


def test_someone_without_any_grant_learns_nothing_about_other_projects_activity(st: Stack, newcomer):  # P2-RE4 #10
    c, _, _ = newcomer
    before = c.get(API + "/projects").body
    assert before["items"] == []
    pid = st.seed_board(f"p2i-{uuid4().hex[:6]}")["project_id"]          # binding a board and creating a task write events
    made = st.engine_as("operator").post(f"{API}/projects/{pid}/tasks", {"title": "p2i", "capability": "dev", "acceptance_policy": "s1-default"},
                                         headers=key())
    assert made.status == 201, made.body
    after = c.get(API + "/projects").body
    assert after == before and after["snapshot_version"] == 0


def test_a_member_still_gets_a_version_that_moves_with_their_own_projects(st: Stack):  # the value keeps its use for members
    op = st.engine_as("operator")
    pid = st.seed_board(f"p2i-{uuid4().hex[:6]}")["project_id"]
    before = op.get(API + "/projects").body["snapshot_version"]
    assert op.post(f"{API}/projects/{pid}/tasks", {"title": "p2i", "capability": "dev", "acceptance_policy": "s1-default"}, headers=key()).status == 201
    assert op.get(API + "/projects").body["snapshot_version"] > before


def test_a_project_member_reads_the_member_list_and_nothing_more(st: Stack, newcomer):  # P2-RW7 major-1 (ADR-0026 §2.2)
    c, name, uid = newcomer
    pid = st.seed_board(f"p2i-{uuid4().hex[:6]}")["project_id"]
    url = f"{API}/projects/{pid}/members"
    assert c.get(url).status in (403, 404)                                   # not a member: nothing
    admin("grant", "--username", name, "--project-id", pid, "--role", "viewer")
    got = c.get(url)
    assert got.status == 200 and name in [m["username"] for m in got.body["items"]]
    assert all(set(m) == {"user_id", "username", "display_name", "version", "role"} for m in got.body["items"])
    operator = st.env["CC_OPERATOR_USERNAME"]
    assert c.get(f"{url}?username={operator}").status == 403                 # looking a person up stays with owner / user_admin
    assert c.get(f"{url}/{uid}").status == 403
    assert c.req("PUT", f"{url}/{uid}", {"expected_version": 1, "role": "owner"}).status == 403
    assert c.req("DELETE", f"{url}/{uid}", {"expected_version": 1}).status == 403


def test_a_proposer_names_the_owner_by_account_name(st: Stack, newcomer):  # P2-RW3 #8 (ADR-0022 §5.3)
    _, name, uid = newcomer
    owner_name = st.env["CC_OWNER_USERNAME"]
    pid = st.seed_board(f"p2i-{uuid4().hex[:6]}")["project_id"]
    admin("grant", "--username", owner_name, "--project-id", pid, "--role", "owner")   # a project owner may propose
    proposer = st.engine_as("owner")
    made = proposer.post(API + "/proposals", {"idea": "p2i 指定 owner", "owner_username": name}, headers=key())
    assert made.status == 201, made.body
    try:
        assert made.body["owner_id"] == uid
        both = proposer.post(API + "/proposals", {"idea": "p2i", "owner_username": name, "owner_id": uid}, headers=key())
        assert both.status == 400
        for bad in ("no-such-user-" + uuid4().hex, name.upper()):                      # exact name only
            r = proposer.post(API + "/proposals", {"idea": "p2i", "owner_username": bad}, headers=key())
            assert (r.status, r.body["code"], r.body["details"].get("field")) == (400, "validation_failed", "owner_username"), r.body
        execute("update engine.users set disabled = true where id=:'u'", u=uid)
        r = proposer.post(API + "/proposals", {"idea": "p2i", "owner_username": name}, headers=key())
        assert (r.status, r.body["details"].get("field")) == (400, "owner_username")   # a disabled account looks like no account
    finally:
        proposer.post(f"{API}/proposals/{made.body['id']}/reject", {"expected_version": made.body["version"]})
