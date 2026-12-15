"""Batch 2 of the internal S3 review (RBAC): S2 four-eyes, S1 Planka drag authorization, S3 attention roles,
S4 cross-project leak through shared agents. SPEC §3.1, ADR-0010 §3 step 4, ADR-0012 §1/§9."""
from __future__ import annotations

import secrets
import time
import uuid

from cc_testkit.fleet import command, register
from cc_testkit.http import Client
from cc_testkit.stack import Stack, admin

from .test_review_batch1 import RawRunner, idem, task_of, wait


def grant(who: str, project: str, role: str, st: Stack) -> None:
    admin("grant", "--username", st.env[f"CC_{who.upper()}_USERNAME"], "--project-id", project, "--role", role)


def submitted(op: Client, project: str, title: str) -> dict:
    r = op.post(f"/api/v1/projects/{project}/tasks", {"title": title, "capability": "dev", "acceptance_policy": "s1-default"},
                headers={"Idempotency-Key": idem()})
    assert r.status == 201, r.body
    assert command(op, r.body["id"], "submit").status == 200
    return task_of(op, r.body["id"])


def decide(c: Client, t: dict):
    appr = c.get(f"/api/v1/approvals/{t['approval_id']}").body
    return c.post(f"/api/v1/approvals/{t['approval_id']}/decision",
                  {"decision": "approve", "digest": appr["digest"], "expected_version": appr["version"]}, headers={"Idempotency-Key": idem()})


def test_S2_task_approval_needs_an_owner_who_is_not_the_author():
    st = Stack()
    op, owner = st.engine_as("operator"), st.engine_as("owner")
    project = st.seed_board(f"IT-S2-{uuid.uuid4().hex[:6]}")["project_id"]
    grant("owner", project, "owner", st)
    t = submitted(op, project, "S2 自己核准")
    r = decide(op, t)
    assert r.status == 403, f"an operator approving their own task must be refused, got {r.status} {r.body}"
    assert task_of(op, t["id"])["state"] == "WAIT_APPROVAL"
    r = decide(owner, t)
    assert r.status == 200, r.body
    assert r.body.get("approver_role") == "owner", r.body
    # an owner who authored the task cannot approve it either
    t2 = submitted(owner, project, "S2 owner 自己建的")
    r = decide(owner, t2)
    assert r.status == 403 and r.body.get("code") == "self_approval", r.body


def test_S1_drag_to_ready_by_a_planka_user_without_a_cc_grant_is_refused():
    st = Stack()
    op, owner = st.engine_as("operator"), st.engine_as("owner")
    seeded = st.seed_board(f"IT-S1-{uuid.uuid4().hex[:6]}")
    project = seeded["project_id"]
    grant("owner", project, "owner", st)
    t = submitted(op, project, "S1 無權限拖曳")
    assert decide(owner, t).status == 200
    t = wait(lambda: task_of(op, t["id"]), lambda x: x["state"] == "HOLD" and x["planka_card_id"], 30, "HOLD + card")
    pk = st.planka()
    name = f"itu{uuid.uuid4().hex[:8]}"
    pw = secrets.token_hex(8) + "Aa1!"
    r = pk.post("/api/users", {"email": f"{name}@example.invalid", "password": pw, "name": name, "username": name, "role": "boardUser"})
    assert r.status == 200, f"create Planka user HTTP {r.status} {r.body}"
    u = r.body["item"]
    pk.post(f"/api/boards/{seeded['board']['id']}/board-memberships", {"userId": u["id"], "role": "editor"})
    c = Client(pk.base)
    r = c.post("/api/access-tokens", {"emailOrUsername": name, "password": pw})
    if r.status == 403 and isinstance(r.body, dict) and "pendingToken" in r.body:  # first login: accept the terms
        terms = c.get("/api/terms").body or {}
        r = c.post("/api/access-tokens/accept-terms", {"pendingToken": r.body["pendingToken"], "signature": (terms.get("item") or {}).get("signature")})
    assert r.status == 200, f"stranger login HTTP {r.status} {r.body}"
    tok = r.body["item"]
    stranger = Client(pk.base, bearer=tok)
    r = stranger.req("PATCH", f"/api/cards/{t['planka_card_id']}", {"listId": seeded["lists"]["ready"], "position": 65536})
    assert r.status == 200, r.body
    time.sleep(8)  # webhook delivery + handling
    assert task_of(op, t["id"])["state"] == "HOLD", "a Planka user with no Command Center grant released the task"
    card = pk.get(f"/api/cards/{t['planka_card_id']}").body["item"]
    assert card["listId"] == seeded["lists"]["backlog"], "the refused move must be restored"


def test_S3_operator_cannot_resolve_and_viewer_cannot_ack_project_attentions():
    st = Stack()
    op, owner, viewer = st.engine_as("operator"), st.engine_as("owner"), st.engine_as("viewer")
    project = st.seed_board(f"IT-S3-{uuid.uuid4().hex[:6]}")["project_id"]
    grant("owner", project, "owner", st)
    grant("viewer", project, "viewer", st)
    t = submitted(op, project, "S3 attention")
    assert decide(owner, t).status == 200
    t = wait(lambda: task_of(op, t["id"]), lambda x: x["state"] == "HOLD" and x["planka_card_id"], 30, "HOLD + card")
    st.planka().req("DELETE", f"/api/cards/{t['planka_card_id']}")  # a project attention without an agent
    key = f"task:{t['id']}:card_deleted"
    x = wait(lambda: [a for a in owner.get("/api/v1/attentions").body["items"] if a["dedup_key"] == key], bool, 30, "attention")[0]
    a = viewer.post(f"/api/v1/attentions/{x['id']}/ack", {})
    assert a.status == 403, f"viewer ack must be refused, got {a.status}"
    # cc_operator may hold fleet_admin on this stack (F2-013 grants it), which may resolve; use a plain operator
    grant("outsider", project, "operator", st)
    plain_op = st.engine_as("outsider")
    r = plain_op.post(f"/api/v1/attentions/{x['id']}/resolve", {"reason": "hide it"})
    assert r.status == 403, f"operator resolve must be refused (owner/fleet_admin only), got {r.status}"


def test_S4_attentions_of_another_project_do_not_leak_through_a_shared_agent(tmp_path):
    st = Stack()
    op, owner, viewer = st.engine_as("operator"), st.engine_as("owner"), st.engine_as("viewer")
    a_proj = st.seed_board(f"IT-S4A-{uuid.uuid4().hex[:6]}")["project_id"]
    b_proj = st.seed_board(f"IT-S4B-{uuid.uuid4().hex[:6]}")["project_id"]
    grant("viewer", a_proj, "viewer", st)
    grant("owner", b_proj, "owner", st)
    raw = RawRunner(st, register(tmp_path, "codex-ai02", [a_proj, b_proj]))
    t = submitted(op, b_proj, "S4 B 專案")
    assert decide(owner, t).status == 200
    assert command(op, t["id"], "ready").status == 200
    raw.claim_one()
    raw.started()
    assert raw.finish(exit_code=137, tree_clear=False).status == 200
    seen = viewer.get("/api/v1/attentions").body["items"]
    leaked = [x for x in seen if x.get("project_id") == b_proj or (x.get("links") or {}).get("task_id") == t["id"]]
    assert not leaked, f"a viewer of project A sees project B's attention: {leaked}"
