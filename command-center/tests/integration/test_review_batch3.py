"""Batch 3 of the internal S3 review: S5 session revocation, S7 forged cardDelete, S10 cross-origin writes and CSP."""
from __future__ import annotations

import json
import os
import secrets
import time
import uuid

from cc_testkit.http import Client
from cc_testkit.stack import Stack, admin

from .test_review_batch1 import task_of, wait
from .test_review_batch2 import decide, grant, submitted


def _user(st: Stack) -> tuple[str, str]:
    name, pw = f"it_{uuid.uuid4().hex[:8]}", secrets.token_hex(10) + "Aa1!"
    os.environ["IT_USER_PASSWORD"] = pw
    admin("ensure-user", "--username", name, "--password-env", "IT_USER_PASSWORD")
    return name, pw


def _login(st: Stack, name: str, pw: str) -> Client:
    c = Client(st.engine_url)
    assert c.post("/api/v1/auth/login", {"username": name, "password": pw}).status == 200
    return c


def test_S5_password_reset_and_disable_end_existing_sessions():
    st = Stack()
    name, pw = _user(st)
    c = _login(st, name, pw)
    assert c.get("/api/v1/projects").status == 200
    os.environ["IT_USER_PASSWORD"] = secrets.token_hex(10) + "Bb2!"
    admin("ensure-user", "--username", name, "--password-env", "IT_USER_PASSWORD")
    assert c.get("/api/v1/projects").status == 401, "a password reset must end the sessions opened with the old password"
    c2 = _login(st, name, os.environ["IT_USER_PASSWORD"])
    admin("disable-user", "--username", name)
    assert c2.get("/api/v1/projects").status == 401, "disabling a user must end their sessions"


def test_S7_a_forged_card_delete_for_a_card_that_still_exists_is_ignored():
    st = Stack()
    op, owner = st.engine_as("operator"), st.engine_as("owner")
    project = st.seed_board(f"IT-S7-{uuid.uuid4().hex[:6]}")["project_id"]
    grant("owner", project, "owner", st)
    t = submitted(op, project, "S7 偽造刪卡")
    assert decide(owner, t).status == 200
    t = wait(lambda: task_of(op, t["id"]), lambda x: x["state"] == "HOLD" and x["planka_card_id"], 30, "HOLD + card")
    body = {"event": "cardDelete", "data": {"item": {"id": t["planka_card_id"]}}, "user": {"id": "1"}}
    r = st.webhook(json.dumps(body).encode())
    assert r.status in (200, 202), r.status
    # the inbox is processed asynchronously: watch long enough for the delivery to be handled
    seen = []
    for _ in range(10):
        seen.append(task_of(op, t["id"])["card_state"])
        time.sleep(1)
    assert set(seen) == {"ok"}, f"the Engine trusted a cardDelete payload without asking Planka: {seen}"


def test_S10_cross_origin_writes_are_refused_and_the_app_has_a_csp():
    st = Stack()
    op = st.engine_as("operator")
    other_origin = st.env.get("CC_PLANKA_URL") or f"http://127.0.0.1:{st.env['CC_PLANKA_PORT']}"
    r = op.post("/api/v1/attentions/00000000-0000-0000-0000-000000000000/ack", {}, headers={"Origin": other_origin})
    assert r.status == 403 and (r.body or {}).get("code") == "cross_origin", f"cross-origin write must be refused: {r.status} {r.body}"
    same = op.post("/api/v1/attentions/00000000-0000-0000-0000-000000000000/ack", {}, headers={"Origin": st.engine_url})
    assert same.status == 404, same.status
    page = Client(st.engine_url).req("GET", "/")
    assert "content-security-policy" in {k.lower() for k in page.headers}, page.headers
