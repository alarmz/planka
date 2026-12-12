"""F2-003 優先級及公平性 (FR-F2-003, owner W2, terminal; ADR-0011 §2, §5).
Given 多 project 有不同 priority 與等待時間; When 施加併發限制及長時間 fixture 排隊; Then 排序/aging 可驗證，project concurrency 不超限，無飢餓。
Scheduling is driven through the real runner claim API (the same claim.schedule path a runner uses), with the injected Engine clock."""
from __future__ import annotations

import uuid

from cc_testkit.dbq import query
from cc_testkit.fleet import RunnerIdentity, clock_advance, clock_reset, ready_task, register
from cc_testkit.stack import Stack, admin

AGING_S = 300  # ADR-0011 §5: one priority level per 5 minutes of waiting


def active_by_project(project_ids: list[str]) -> dict[str, int]:
    rows = query("""select t.project_id::text p, count(*)::int n from engine.attempts a join engine.tasks t on t.id = a.task_id
                    where t.project_id = any(%s::uuid[]) and a.state in ('leased','running') group by t.project_id""", [project_ids])
    return {r["p"]: r["n"] for r in rows}


def test_F2_003_order_aging_concurrency(record, tmp_path):
    c = "F2-003"
    st = Stack()
    op = st.engine_as("operator")
    tag = uuid.uuid4().hex[:6]
    p1, p2, p3 = (st.seed_board(f"F2-003-{n}-{tag}")["project_id"] for n in ("order", "lim1", "lim2"))
    try:
        # ---- 1. ordering: effective priority, then ready time (FIFO within a priority)
        solo = RunnerIdentity(st, register(tmp_path, "claude-ai01", [p1]))
        made = {}
        for name, prio in (("c-p4-oldest", 4), ("a-p2", 2), ("b-p0", 0), ("d-p2-later", 2)):
            made[ready_task(op, p1, f"F2-003 {name}", priority=prio)["id"]] = name
        order = []
        for _ in range(4):
            cl = solo.claim()
            assert cl, "claim returned no work while READY tasks exist"
            order.append(made[cl["envelope"]["task_id"]])
            solo.ack(cl)
            assert solo.finish(cl).status == 200
        assert record(c, "priority order, FIFO within equal priority", order == ["b-p0", "a-p2", "d-p2-later", "c-p4-oldest"], order)

        # ---- 2. aging under a continuous stream of urgent work: the old low-priority task is not starved
        low = ready_task(op, p1, "F2-003 low-p4", priority=4)["id"]
        taken_at = None
        stream = []
        for rnd in range(8):
            stream.append(ready_task(op, p1, f"F2-003 urgent {rnd}", priority=0)["id"])
            cl = solo.claim()
            assert cl, f"round {rnd}: no work claimed"
            solo.ack(cl)
            assert solo.finish(cl).status == 200
            if cl["envelope"]["task_id"] == low:
                taken_at = rnd
                break
            clock_advance(AGING_S)
        waited = None
        if taken_at is not None:
            waited = query("""select extract(epoch from (select min(l.created_at) from engine.leases l join engine.attempts a on a.id = l.attempt_id
                                                       where a.task_id = %s) - ready_at)::int s from engine.tasks where id = %s""", [low, low])[0]["s"]
        assert record(c, "aging: priority-4 task overtakes fresh priority-0 work after 4 levels of waiting (round 4)",
                      taken_at == 4, {"taken_at_round": taken_at, "waited_engine_s": waited})
        assert record(c, "before aging caught up, urgent work went first (ordering still applied)", taken_at is None or taken_at > 0, taken_at)

        # ---- 3. per-project concurrency limits with idle capacity available
        admin("project-limit", "--project-id", p2, "--max-concurrency", "1")
        admin("project-limit", "--project-id", p3, "--max-concurrency", "2")
        fleet = [RunnerIdentity(st, register(tmp_path, u, [p2, p3])) for u in ("claude-ai02", "codex-ai01", "codex-ai02", "claude-mis")]
        lim_tasks = {p2: [ready_task(op, p2, f"F2-003 lim1 {i}", priority=1)["id"] for i in range(3)],
                     p3: [ready_task(op, p3, f"F2-003 lim2 {i}", priority=2)["id"] for i in range(3)]}
        held, peaks = [], []
        for r in fleet:
            cl = r.claim()
            if cl:
                r.ack(cl)
                held.append((r, cl))
            peaks.append(active_by_project([p2, p3]))
        now = active_by_project([p2, p3])
        assert record(c, "limits hold: project lim1 ≤ 1 active, project lim2 ≤ 2 active at every step",
                      all(pk.get(p2, 0) <= 1 and pk.get(p3, 0) <= 2 for pk in peaks), peaks)
        assert record(c, "capacity used up to the limits (1 + 2 running, one agent left idle)", now.get(p2) == 1 and now.get(p3) == 2 and len(held) == 3,
                      {"active": now, "held": len(held)})
        states = [op.get(f"/api/v1/tasks/{t}").body for t in lim_tasks[p2]]
        waiting = [w for w in states if w["state"] == "READY"]
        assert record(c, "READY tasks of the full project say why they wait",
                      bool(waiting) and all(w.get("wait_reason") == "project_concurrency_limit" for w in waiting),
                      [(w["id"], w.get("wait_reason")) for w in waiting])

        # finishing the lim1 task frees exactly one slot for that project
        r1, cl1 = next((r, cl) for r, cl in held if cl["envelope"]["task_id"] in lim_tasks[p2])
        assert r1.finish(cl1).status == 200
        idle = next(r for r in fleet if all(r is not h for h, _ in held))
        nxt = idle.claim()
        assert record(c, "freed slot goes to the waiting task of the limited project", bool(nxt) and nxt["envelope"]["task_id"] in lim_tasks[p2],
                      nxt and nxt["envelope"]["task_id"])
        if nxt:
            idle.ack(nxt)
        assert record(c, "still within limits after re-dispatch", active_by_project([p2, p3]).get(p2, 0) <= 1, active_by_project([p2, p3]))
        for r, cl in held:
            if cl is not cl1:
                r.finish(cl)
        if nxt:
            idle.finish(nxt)
    finally:
        clock_reset()
