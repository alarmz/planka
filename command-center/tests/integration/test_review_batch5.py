"""Batch 5 of the internal S3 review: E5 (no new work while an old attempt's stop is unconfirmed), E6 (events fenced by the
fencing token, not only the epoch). SPEC §5.1."""
from __future__ import annotations

import time
import uuid
from datetime import UTC, datetime

from cc_testkit.dbq import query
from cc_testkit.fleet import advance_clock_steps, clock_reset, command, held_task, register

from .test_review_batch1 import RawRunner, task_of, wait


def _ev(claim: dict, seq: int, kind: str) -> dict:
    a = claim["attempt_id"]
    return {"attempt_id": a, "epoch": claim["epoch"], "seq": seq, "kind": kind, "raw_ref": f"raw:{a}:{seq}",
            "at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"), "data": {"stage_kind": "dev"}}


def test_E6_an_older_holder_with_a_rotated_token_cannot_post_events(tmp_path):
    from cc_testkit.stack import Stack
    st = Stack()
    op = st.engine_as("operator")
    project = st.seed_board(f"IT-E6-{uuid.uuid4().hex[:6]}")["project_id"]
    raw = RawRunner(st, register(tmp_path, "codex-ai02", [project]))
    t = held_task(op, project, "E6 舊 token")
    assert command(op, t["id"], "ready").status == 200
    old = dict(raw.claim_one())
    new = raw.claim_one()  # re-delivery of the un-ACKed lease rotates the token, same epoch
    assert new["attempt_id"] == old["attempt_id"] and new["epoch"] == old["epoch"] and new["fencing_token"] != old["fencing_token"]
    a = old["attempt_id"]
    r = raw.c.post(f"/api/v1/attempts/{a}/events", {"events": [_ev(old, 0, "started")], "fencing_token": old["fencing_token"]})
    assert r.status == 409, f"the stale holder's ACK must be refused, got {r.status} {r.body}"
    assert task_of(op, t["id"])["state"] == "LEASED"
    r = raw.c.post(f"/api/v1/attempts/{a}/events", {"events": [_ev(new, 0, "started")], "fencing_token": new["fencing_token"]})
    assert r.status == 202, r.body
    assert task_of(op, t["id"])["state"] == "RUNNING"


def test_E5_an_agent_whose_old_attempt_may_still_run_gets_no_new_work(tmp_path):
    from cc_testkit.stack import Stack
    st = Stack()
    op = st.engine_as("operator")
    project = st.seed_board(f"IT-E5-{uuid.uuid4().hex[:6]}")["project_id"]
    raw = RawRunner(st, register(tmp_path, "codex-ai02", [project]))
    t1 = held_task(op, project, "E5 第一個")
    assert command(op, t1["id"], "ready").status == 200
    c1 = raw.claim_one()
    r = raw.c.post(f"/api/v1/attempts/{c1['attempt_id']}/events", {"events": [_ev(c1, 0, "started")], "fencing_token": c1["fencing_token"]})
    assert r.status == 202
    try:
        advance_clock_steps(80)  # no heartbeat past the 60 s lease: the attempt becomes recovery_pending, unreported
        wait(lambda: query("select state from engine.attempts where id = %s", [c1["attempt_id"]])[0]["state"],
             lambda s: s == "recovery_pending", 30, "lease expired")
        t2 = held_task(op, project, "E5 第二個")
        assert command(op, t2["id"], "ready").status == 200
        got = []
        for _ in range(5):
            r = raw.c.post("/api/v1/runner/claim", {"agent_id": raw.agent_id})
            got.append(r.status)
            time.sleep(1)
        assert 200 not in got, f"the agent got new work while its old attempt's stop is unconfirmed: {got}"
    finally:
        clock_reset()
