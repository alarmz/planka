"""C1-006 runner 事件契約 (FR-C1-006, owner W3, terminal; ADR-0010, SPEC §6.1).
Given 真 process fixture，可輸出合法及畸形 JSONL; When 啟動、輸出未知 event、malformed event、finish;
Then 合法事件保留，未知安全分類，畸形不產生假 PASS。"""
from __future__ import annotations

import json
import re
import time
import uuid

import pytest
from cc_testkit.dbq import query
from cc_testkit.stack import Stack, admin, idem, run_script

KINDS = {"started", "session", "message", "tool_start", "tool_end", "progress", "error", "finished", "unknown", "malformed"}
SECRETISH = re.compile(r"TOKEN|SECRET|PASSWORD|PASSWD|DSN|API_?KEY|CREDENTIAL|AUTH", re.IGNORECASE)
# scenario -> (fake exit code, attempt must succeed?, malformed count, unknown count)
CASES = {
    ("unknown_event", "claude"): (0, True, 0, 1),
    ("unknown_event", "codex"): (0, True, 0, 1),
    ("malformed", "claude"): (0, False, 2, 0),
    ("malformed", "codex"): (0, False, 2, 0),
    ("malformed_then_success", "claude"): (0, True, 1, 0),
}


def wait_attempt_terminal(op, task_id: str, timeout: float = 90) -> dict:
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        r = op.get(f"/api/v1/tasks/{task_id}/attempts")
        assert r.status == 200, f"attempts HTTP {r.status} {r.body}"
        items = r.body["items"]
        last = items
        if items and items[0]["state"] in ("succeeded", "failed", "canceled", "recovery_pending"):
            return dict(items[0])
        time.sleep(1)
    raise AssertionError(f"attempt did not reach a terminal state within {timeout}s: {last}")


@pytest.mark.parametrize(("scenario", "dialect"), sorted(CASES))
def test_C1_006_runner_event_contract(scenario, dialect, record, tmp_path):
    c = "C1-006"
    rc, must_succeed, n_malformed, n_unknown = CASES[(scenario, dialect)]
    st = Stack()
    seeded = st.seed_board(f"C1-006-{scenario[:8]}-{uuid.uuid4().hex[:4]}")
    token, trace = tmp_path / "runner.token", tmp_path / "fake-trace.jsonl"
    agent = admin("register-agent", "--unix-user", "claude-ai02" if dialect == "claude" else "codex-ai02", "--provider", dialect,
                  "--capability", "dev", "--project-id", seeded["project_id"], "--token-out", str(token))
    op = st.engine_as("operator")
    t = st.approved_task(op, seeded["project_id"], f"C1-006 {scenario}/{dialect}")
    start = run_script("runner-ctl.sh", "start", "--agent-id", agent["agent_id"], "--token-file", str(token), "--scenario", scenario,
                       "--dialect", dialect, "--fake-trace", str(trace))
    assert record(c, f"[{scenario}/{dialect}] runner process started", start.returncode == 0, start.stderr[-500:])
    try:
        r = op.post(f"/api/v1/tasks/{t['id']}/commands", {"command": "ready", "expected_version": t["version"]}, headers={"Idempotency-Key": idem()})
        assert r.status == 200, f"ready HTTP {r.status} {r.body}"
        att = wait_attempt_terminal(op, t["id"])
        status = run_script("runner-ctl.sh", "status", "--agent-id", agent["agent_id"])
        assert record(c, f"[{scenario}/{dialect}] runner survived the provider output (still up)",
                      status.returncode == 0 and json.loads(status.stdout.strip().splitlines()[-1])["runner"] == "up", status.stdout[-300:])
    finally:
        run_script("runner-ctl.sh", "stop", "--agent-id", agent["agent_id"])

    evs = query("select seq, epoch, kind, raw_ref, failure_class, data from engine.attempt_events where attempt_id = %s order by seq", [att["id"]])
    kinds = [e["kind"] for e in evs]
    assert record(c, f"[{scenario}/{dialect}] events recorded", len(evs) >= 3, kinds)
    seqs = [e["seq"] for e in evs]
    assert record(c, f"[{scenario}/{dialect}] seq is 0..n-1 without gaps or duplicates", seqs == list(range(len(evs))), seqs)
    assert record(c, f"[{scenario}/{dialect}] every event carries the attempt's lease epoch", {e["epoch"] for e in evs} == {att["lease_epoch"]},
                  sorted({e["epoch"] for e in evs}))
    assert record(c, f"[{scenario}/{dialect}] only contract kinds stored", set(kinds) <= KINDS, sorted(set(kinds) - KINDS))
    assert record(c, f"[{scenario}/{dialect}] exactly one finished, last, with the real process exit code",
                  kinds.count("finished") == 1 and kinds[-1] == "finished" and evs[-1]["data"].get("exit_code") == rc, evs[-1])
    assert record(c, f"[{scenario}/{dialect}] {n_unknown} unknown event(s), each with raw_ref", kinds.count("unknown") == n_unknown
                  and all(e["raw_ref"] for e in evs if e["kind"] == "unknown"), [e for e in evs if e["kind"] == "unknown"])
    assert record(c, f"[{scenario}/{dialect}] {n_malformed} malformed event(s), each with raw_ref", kinds.count("malformed") == n_malformed
                  and all(e["raw_ref"] for e in evs if e["kind"] == "malformed"), [e for e in evs if e["kind"] == "malformed"])
    if n_unknown or scenario == "malformed_then_success":
        assert record(c, f"[{scenario}/{dialect}] legitimate events around the odd one are kept", "message" in kinds, kinds)

    task = op.get(f"/api/v1/tasks/{t['id']}").body
    if must_succeed:
        assert record(c, f"[{scenario}/{dialect}] attempt succeeded and task moved to REVIEW_QUEUED (never DONE)",
                      att["state"] == "succeeded" and task["state"] == "REVIEW_QUEUED", {"attempt": att["state"], "task": task["state"]})
    else:
        assert record(c, f"[{scenario}/{dialect}] garbage + exit 0 is NOT a success (no fake PASS)",
                      att["state"] == "failed" and att["failure_class"] and task["state"] not in ("REVIEW_QUEUED", "DONE"),
                      {"attempt": att, "task": task["state"]})

    rec = [json.loads(ln) for ln in trace.read_text().splitlines()] if trace.exists() else []
    assert record(c, f"[{scenario}/{dialect}] fake provider was really executed by the runner", len(rec) == 1, len(rec))
    tok = token.read_text().strip()
    assert record(c, f"[{scenario}/{dialect}] runner token not on the provider command line", tok not in json.dumps(rec[0]["argv"]))
    leaked = [k for k in rec[0]["env_keys"] if SECRETISH.search(k) and not k.startswith("CC_FAKE_")]
    assert record(c, f"[{scenario}/{dialect}] no credential-like env vars handed to the provider", not leaked, leaked)
