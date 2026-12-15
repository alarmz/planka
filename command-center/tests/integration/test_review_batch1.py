"""Batch 1 of the internal S3 review: E1 (approval bypass), E2 (cancel while LEASED), E3 (review tree not clear)."""
from __future__ import annotations

import time
import uuid
from datetime import UTC, datetime
from typing import Any

from cc_testkit.dbq import query
from cc_testkit.fleet import command, held_task, register, runner_ctl
from cc_testkit.http import Client
from cc_testkit.stack import Stack, admin


def idem() -> str:
    return f"it-{uuid.uuid4()}"


def wait(fn, pred, timeout: float, what: str):
    end, last = time.time() + timeout, None
    while time.time() < end:
        last = fn()
        if pred(last):
            return last
        time.sleep(1)
    raise AssertionError(f"timeout: {what}; last={last}")


class RawRunner:
    """A runner that speaks the protocol by hand, so a test can stop between claim and ACK."""

    def __init__(self, st: Stack, agent: dict[str, Any]) -> None:
        self.agent_id = agent["agent_id"]
        self.c = Client(st.engine_url, bearer=agent["token_file"].read_text().strip())
        self.claim: dict[str, Any] = {}

    def claim_one(self, timeout: float = 30) -> dict[str, Any]:
        def once():
            r = self.c.post("/api/v1/runner/claim", {"agent_id": self.agent_id})
            return r.body if r.status == 200 else None
        self.claim = wait(once, bool, timeout, "claim")
        return self.claim

    def fence(self) -> dict[str, Any]:
        return {"epoch": self.claim["epoch"], "fencing_token": self.claim["fencing_token"]}

    def started(self) -> Any:
        a = self.claim["attempt_id"]
        ev = {"attempt_id": a, "epoch": self.claim["epoch"], "seq": 0, "kind": "started", "raw_ref": f"raw:{a}:0",
              "at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"), "data": {"stage_kind": self.claim["envelope"]["stage_kind"]}}
        return self.c.post(f"/api/v1/attempts/{a}/events", {"events": [ev], "fencing_token": self.claim["fencing_token"]})

    def finish(self, **body: Any) -> Any:
        a = self.claim["attempt_id"]
        return self.c.post(f"/api/v1/attempts/{a}/finish", {**self.fence(), "head_sha": None, **body},
                           headers={"Idempotency-Key": f"runner-finish-{a}"})


def task_of(op: Client, tid: str) -> dict[str, Any]:
    out: dict[str, Any] = op.get(f"/api/v1/tasks/{tid}").body
    return out


def test_E1_hold_cannot_skip_a_pending_approval(tmp_path):
    """SPEC §5: WAIT_APPROVAL never dispatches; only an approve decision leaves it (to HOLD/READY)."""
    st = Stack()
    op = st.engine_as("operator")
    project = st.seed_board(f"IT-E1-{uuid.uuid4().hex[:6]}")["project_id"]
    r = op.post(f"/api/v1/projects/{project}/tasks", {"title": "E1 繞過核准", "capability": "dev", "acceptance_policy": "s1-default"},
                headers={"Idempotency-Key": idem()})
    tid = r.body["id"]
    assert command(op, tid, "submit").status == 200
    assert task_of(op, tid)["state"] == "WAIT_APPROVAL"
    h = command(op, tid, "hold")
    assert h.status in (409, 422), f"hold on a pending approval must be refused, got {h.status} {h.body}"
    rd = command(op, tid, "ready")
    assert rd.status in (409, 422), f"ready on a pending approval must be refused, got {rd.status} {rd.body}"
    t = task_of(op, tid)
    assert t["state"] == "WAIT_APPROVAL", t["state"]
    appr = op.get(f"/api/v1/approvals/{t['approval_id']}").body
    assert appr["decision"] == "pending"


def test_E2_cancel_while_leased_ends_canceled_after_the_runner_confirms(tmp_path):
    """SPEC §5: LEASED -> CANCEL_REQUESTED -> CANCELED once the runner confirms the stop; no quarantine of a healthy agent."""
    st = Stack()
    op = st.engine_as("operator")
    project = st.seed_board(f"IT-E2-{uuid.uuid4().hex[:6]}")["project_id"]
    raw = RawRunner(st, register(tmp_path, "codex-ai02", [project]))
    t = held_task(op, project, "E2 LEASED 取消")
    tid = t["id"]
    assert command(op, tid, "ready").status == 200
    raw.claim_one()
    assert task_of(op, tid)["state"] == "LEASED"
    c = command(op, tid, "cancel")
    assert c.status == 200 and task_of(op, tid)["state"] == "CANCEL_REQUESTED", c.body
    s = raw.started()  # the runner had not seen the cancel yet: its ACK arrives late
    assert s.status == 202, f"a late ACK under CANCEL_REQUESTED must be accepted, got {s.status} {s.body}"
    assert task_of(op, tid)["state"] == "CANCEL_REQUESTED"
    f = raw.finish(exit_code=143, tree_clear=True, failure_class="canceled")
    assert f.status == 200, f.body
    t = wait(lambda: task_of(op, tid), lambda x: x["state"] != "CANCEL_REQUESTED", 20, "cancel confirmed")
    assert t["state"] == "CANCELED", t["state"]
    ag = query("select state from engine.agents where id = %s", [raw.agent_id])[0]["state"]
    assert ag != "quarantined", ag


def test_E3_review_with_process_tree_not_clear_needs_attention(tmp_path):
    """A review whose provider tree survived must not leave the task in REVIEWING with no attempt (stuck forever)."""
    st = Stack()
    op = st.engine_as("operator")
    project = st.seed_board(f"IT-E3-{uuid.uuid4().hex[:6]}")["project_id"]
    admin("repo-bind", "--project-id", project)
    dev = register(tmp_path, "codex-ai02", [project])
    reviewer = RawRunner(st, register(tmp_path, "claude-alarmchang", [project], capabilities=("review",)))
    t = held_task(op, project, "E3 審查殘留")
    tid = t["id"]
    runner_ctl("start", "--agent-id", dev["agent_id"], "--token-file", str(dev["token_file"]), "--scenario", "success", "--dialect", "codex")
    try:
        assert command(op, tid, "ready").status == 200
        wait(lambda: task_of(op, tid), lambda x: x["state"] in ("REVIEW_QUEUED", "NEEDS_ATTENTION"), 120, "dev done")
        assert task_of(op, tid)["state"] == "REVIEW_QUEUED"
        claim = reviewer.claim_one()
        assert claim["envelope"]["stage_kind"] == "review"
        assert reviewer.started().status == 202
        assert task_of(op, tid)["state"] == "REVIEWING"
        f = reviewer.finish(exit_code=137, tree_clear=False)
        assert f.status == 200, f.body
        t = task_of(op, tid)
        assert t["state"] == "NEEDS_ATTENTION", f"task left in {t['state']} with no live attempt"
        ag = query("select state from engine.agents where id = %s", [reviewer.agent_id])[0]["state"]
        assert ag == "quarantined"
    finally:
        runner_ctl("stop", "--agent-id", dev["agent_id"])
