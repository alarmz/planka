"""F2-013 不明取消結果 (FR-F2-013, owner W3, terminal; ADR-0011 §6, §8).
Given 失聯 worker 仍可能活著; When 取消後切斷 ACK，嘗試重新派工; Then 保持 quarantine/attention，不假裝停止或重派。"""
from __future__ import annotations

import json
import time
import uuid

from cc_testkit.dbq import query
from cc_testkit.fleet import advance_clock_steps, clock_reset, command, pid_alive, ready_task, register, runner_ctl
from cc_testkit.stack import Stack, admin


def wait(fn, pred, timeout: float, what: str):
    end, last = time.time() + timeout, None
    while time.time() < end:
        last = fn()
        if pred(last):
            return last
        time.sleep(1)
    raise AssertionError(f"timeout: {what}; last={last}")


def test_F2_013_unconfirmed_cancel_keeps_quarantine(record, tmp_path):
    c = "F2-013"
    st = Stack()
    # the operator must be able to lift a quarantine in general (fleet_admin), so a refusal below can only come from the
    # unconfirmed stop, not from missing rights
    admin("grant", "--username", st.env["CC_OPERATOR_USERNAME"], "--role", "fleet_admin")
    op = st.engine_as("operator")
    project = st.seed_board(f"F2-013-{uuid.uuid4().hex[:6]}")["project_id"]
    w = register(tmp_path, "codex-ai02", [project])
    spare = register(tmp_path, "claude-alarmchang", [project])
    trace = tmp_path / "trace.jsonl"
    task = ready_task(op, project, "F2-013 不明取消")
    tid = task["id"]
    task_of = lambda: op.get(f"/api/v1/tasks/{tid}").body  # noqa: E731
    attempts = lambda: query("select id::text, state, failure_class from engine.attempts where task_id = %s order by seq", [tid])  # noqa: E731
    agent_state = lambda aid: next(a["state"] for a in op.get("/api/v1/agents").body["items"] if a["id"] == aid)  # noqa: E731
    try:
        runner_ctl("start", "--agent-id", w["agent_id"], "--token-file", str(w["token_file"]), "--scenario", "hang", "--dialect", "codex",
                   "--via-proxy", "--fake-trace", str(trace), "--grace-s", "3")
        wait(task_of, lambda t: t["state"] == "RUNNING", 60, "task RUNNING")
        provider = json.loads(trace.read_text().splitlines()[0])["pid"]
        runner_ctl("start", "--agent-id", spare["agent_id"], "--token-file", str(spare["token_file"]), "--scenario", "success", "--dialect", "claude")

        # Cut the worker off, then cancel: the stop request cannot reach it and no ACK can come back.
        runner_ctl("partition", "--agent-id", w["agent_id"])
        r = command(op, tid, "cancel")
        assert record(c, "cancel accepted as a request, not as a confirmed stop", r.status == 200 and r.body.get("status") == "requested"
                      and r.body.get("state") == "CANCEL_REQUESTED", r.body)
        advance_clock_steps(80)  # past the 60 s lease without any heartbeat
        t = wait(task_of, lambda t: t["state"] != "CANCEL_REQUESTED", 30, "lease expiry handled")
        att = attempts()
        assert record(c, "unconfirmed cancel → NEEDS_ATTENTION, not CANCELED", t["state"] == "NEEDS_ATTENTION", t["state"])
        assert record(c, "attempt outcome unknown (recovery_pending), not canceled", [a["state"] for a in att] == ["recovery_pending"], att)
        assert record(c, "worker identity quarantined", agent_state(w["agent_id"]) == "quarantined", agent_state(w["agent_id"]))
        alerts = op.get("/api/v1/attentions").body["items"]
        key = f"attempt:{att[0]['id']}:cancel_unconfirmed"
        assert record(c, "attention raised for the unconfirmed cancel", any(a["dedup_key"] == key and a["state"] == "open" for a in alerts),
                      [a["dedup_key"] for a in alerts])
        assert record(c, "the worker's provider really is still alive (the Engine did not pretend it stopped)", pid_alive(provider), provider)

        # Attempts to re-dispatch are refused; the idle spare agent gets nothing.
        rt = command(op, tid, "retry")
        assert record(c, "retry refused while the stop is unconfirmed (409 unconfirmed_stop)", rt.status == 409 and rt.body.get("code") == "unconfirmed_stop",
                      {"status": rt.status, "body": rt.body})
        rd = command(op, tid, "ready")
        assert record(c, "ready refused too", rd.status in (409, 422), rd.status)
        en = op.post(f"/api/v1/agents/{w['agent_id']}/commands", {"command": "enable"}, headers={"Idempotency-Key": f"t-{uuid.uuid4()}"})
        samples = []
        for _ in range(6):
            samples.append((len(attempts()), task_of()["state"]))
            time.sleep(2)
        assert record(c, "no new attempt and state held for 12 s (spare agent idle and polling)",
                      all(s == (1, "NEEDS_ATTENTION") for s in samples), samples)
        assert record(c, "quarantine cannot be lifted while the stop is unconfirmed", en.status == 409 and agent_state(w["agent_id"]) == "quarantined",
                      {"enable": en.status, "state": agent_state(w["agent_id"])})

        # Reconnect: the worker learns it was fenced, stops the provider, reports. Only now is the attempt canceled;
        # the task stays with a human (NEEDS_ATTENTION) — nothing is auto re-dispatched.
        runner_ctl("heal", "--agent-id", w["agent_id"])
        att = wait(attempts, lambda a: a[0]["state"] == "canceled", 90, "attempt canceled after the stop report")
        assert record(c, "after the report: attempt canceled, provider gone", not pid_alive(provider), provider)
        assert record(c, "task still waits for a human after the confirmed stop", task_of()["state"] == "NEEDS_ATTENTION" and len(att) == 1,
                      {"state": task_of()["state"], "attempts": len(att)})
    finally:
        for a in (w, spare):
            try:
                runner_ctl("heal", "--agent-id", a["agent_id"])
            except AssertionError:
                pass
            runner_ctl("stop", "--agent-id", a["agent_id"])
        clock_reset()
