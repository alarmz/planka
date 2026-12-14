"""C1-003 雙 scheduler 原子 claim (FR-C1-003, owner W2, terminal; ADR-0010).
Given 兩 scheduler、單一 ready task / worker; When 以 barrier 同時 claim，重複 100 輪; Then 每輪最多一 active lease/attempt，DB invariant 成立。"""
from __future__ import annotations

import json
import subprocess
import time
import uuid

from cc_testkit.dbq import query
from cc_testkit.stack import ROOT, Stack, admin, idem

ROUNDS = 100


def tick_pair(start_ns: int) -> list[dict]:
    procs = [subprocess.Popen(["bash", str(ROOT / "scripts/engine-ctl.sh"), "scheduler-tick", "--instance", inst, "--start-at", str(start_ns)],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, cwd=ROOT) for inst in ("sched-A", "sched-B")]
    outs = []
    for p in procs:
        out, err = p.communicate(timeout=60)
        assert p.returncode == 0, f"scheduler tick rc={p.returncode}: {err[-500:]}"
        outs.append(json.loads(out.strip().splitlines()[-1]))
    return outs


def test_C1_003_dual_scheduler_atomic_claim(record, tmp_path):
    c = "C1-003"
    st = Stack()
    seeded = st.seed_board(f"C1-003-{uuid.uuid4().hex[:6]}")
    token = tmp_path / "runner.token"
    agent = admin("register-agent", "--unix-user", "codex-ai01", "--provider", "codex", "--capability", "dev",
                  "--project-id", seeded["project_id"], "--token-out", str(token))
    op, runner = st.engine_as("operator"), st.runner(token)
    last_epoch, rounds, multi, none, foreign = 0, [], [], [], []

    for i in range(ROUNDS):
        t = st.approved_task(op, seeded["project_id"], f"C1-003 round {i}")
        r = op.post(f"/api/v1/tasks/{t['id']}/commands", {"command": "ready", "expected_version": t["version"]}, headers={"Idempotency-Key": idem()})
        assert r.status == 200, f"round {i}: ready HTTP {r.status} {r.body}"
        outs = tick_pair(time.time_ns() + 1_500_000_000)  # both processes released into claim at the same instant
        leased = [lz for o in outs for lz in o["leased"]]
        if len(leased) > 1:
            multi.append({"round": i, "leased": leased})
        if not leased:
            none.append(i)
        if any(lz["task_id"] != t["id"] or lz["agent_id"] != agent["agent_id"] for lz in leased):
            foreign.append({"round": i, "leased": leased})

        active_att = query("select count(*) n from engine.attempts where task_id = %s and state in ('leased','running')", [t["id"]])[0]["n"]
        active_lease = query("select count(*) n, max(epoch) e from engine.leases where agent_id = %s and released_at is null", [agent["agent_id"]])[0]
        assert record(c, f"round {i}: ≤1 active attempt and ≤1 active lease", active_att <= 1 and active_lease["n"] <= 1,
                      {"attempts": active_att, "leases": active_lease["n"]})
        if leased:
            assert record(c, f"round {i}: epoch strictly increases", active_lease["e"] is not None and active_lease["e"] > last_epoch,
                          {"prev": last_epoch, "now": active_lease["e"]})
            last_epoch = active_lease["e"]
            # clear the worker for the next round, acting as the registered runner identity
            cl = runner.post("/api/v1/runner/claim", {"agent_id": agent["agent_id"]})
            assert cl.status == 200, f"round {i}: claim HTTP {cl.status} {cl.body}"
            fence = {"epoch": cl.body["epoch"], "fencing_token": cl.body["fencing_token"]}
            ev = runner.post(f"/api/v1/attempts/{cl.body['attempt_id']}/events",
                             {"events": [{"attempt_id": cl.body["attempt_id"], "epoch": fence["epoch"], "seq": 0, "kind": "started",
                                          "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}],
                              "fencing_token": fence["fencing_token"]})  # events are fenced by the token too (ADR-0015 §7)
            assert ev.status == 202, f"round {i}: ACK HTTP {ev.status} {ev.body}"
            fin = runner.post(f"/api/v1/attempts/{cl.body['attempt_id']}/finish", {**fence, "exit_code": 0, "head_sha": None},
                              headers={"Idempotency-Key": idem()})
            assert fin.status == 200, f"round {i}: finish HTTP {fin.status} {fin.body}"
        rounds.append(len(leased))

    assert record(c, f"{ROUNDS} rounds executed", len(rounds) == ROUNDS, len(rounds))
    assert record(c, "never more than one lease per round across both schedulers", not multi, multi[:5])
    assert record(c, "eligible work was claimed every round (liveness)", not none, none[:10])
    assert record(c, "only the ready task / registered worker was leased", not foreign, foreign[:5])
    dup = query("select epoch, count(*) n from engine.leases where agent_id = %s group by epoch having count(*) > 1", [agent["agent_id"]])
    assert record(c, "no duplicate epoch for the worker", not dup, dup)
    overlap = query("""select a.id, b.id from engine.leases a join engine.leases b
                       on a.agent_id = b.agent_id and a.id < b.id
                       and a.created_at < coalesce(b.released_at, 'infinity') and b.created_at < coalesce(a.released_at, 'infinity')
                       where a.agent_id = %s""", [agent["agent_id"]])
    assert record(c, "no two leases of the worker overlapped in time", not overlap, overlap[:5])
    per_task = query("""select task_id, count(*) n from engine.attempts a join engine.tasks t on t.id = a.task_id
                        where t.project_id = %s and a.stage_kind = 'dev' group by task_id having count(*) <> 1""", [seeded["project_id"]])
    assert record(c, "exactly one dev attempt per task", not per_task, per_task[:5])
