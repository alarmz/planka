"""P3-005 併發循環偵測 (FR-P3-005, owner W2, terminal; ADR-0012 §4).
Given 同 project A/B 無依賴; When 兩 client 同時加 A→B / B→A; Then 最多一個成功，無 cycle；self/cross-project 也拒絕。"""
from __future__ import annotations

import threading
import uuid

from cc_testkit.dbq import query
from cc_testkit.stack import Stack, idem

ROUNDS = 25


def put_deps(client, task_id: str, prereqs: list[str]):
    cur = client.get(f"/api/v1/tasks/{task_id}").body
    return client.req("PUT", f"/api/v1/tasks/{task_id}/dependencies", {"prerequisite_ids": prereqs, "expected_version": cur["version"]},
                      headers={"Idempotency-Key": idem()})


def race(*calls: tuple) -> list[int]:
    """Run the PUTs from separate threads released by one barrier (two clients at the same instant)."""
    gate = threading.Barrier(len(calls))
    out: list[int] = [0] * len(calls)

    def go(i: int, client, task: str, prereq: str) -> None:
        gate.wait()
        out[i] = put_deps(client, task, [prereq]).status

    ts = [threading.Thread(target=go, args=(i, *c)) for i, c in enumerate(calls)]
    for t in ts:
        t.start()
    for t in ts:
        t.join(30)
    return out


def has_cycle(project_id: str) -> bool:
    rows = query("""with recursive walk(start, cur, path) as (
                      select d.task_id, d.prerequisite_id, array[d.task_id] from engine.dependencies d where d.project_id = %s
                      union all
                      select w.start, d.prerequisite_id, w.path || d.task_id from walk w join engine.dependencies d on d.task_id = w.cur
                      where not d.task_id = any(w.path))
                    select count(*)::int n from walk where cur = start""", [project_id])
    return rows[0]["n"] > 0


def test_P3_005_concurrent_cycle_detection(record):
    c = "P3-005"
    st = Stack()
    p1 = st.seed_board(f"P3-005-{uuid.uuid4().hex[:6]}")["project_id"]
    p2 = st.seed_board(f"P3-005b-{uuid.uuid4().hex[:6]}")["project_id"]
    ca, cb = st.engine_as("operator"), st.engine_as("operator")  # two independent sessions = two clients
    outcomes: list[tuple[int, int]] = []
    winners = {"a": 0, "b": 0}
    for i in range(ROUNDS):
        a = st.approved_task(ca, p1, f"P3-005 r{i} A")["id"]
        b = st.approved_task(ca, p1, f"P3-005 r{i} B")["id"]
        sa, sb = race((ca, b, a), (cb, a, b))  # client 1: B needs A; client 2: A needs B
        outcomes.append((sa, sb))
        winners["a"] += sa == 200
        winners["b"] += sb == 200
        edges = query("select count(*)::int n from engine.dependencies where task_id = any(%s::uuid[])", [[a, b]])[0]["n"]
        assert record(c, f"round {i}: at most one edge committed", edges <= 1, {"edges": edges, "statuses": outcomes[-1]})
    assert record(c, "every round: exactly one 200 and one 422 (cycle)", all(sorted(o) == [200, 422] for o in outcomes), outcomes)
    assert record(c, "no cycle anywhere in the project graph", not has_cycle(p1))
    assert record(c, "both clients won some rounds (real race, not serial)", winners["a"] > 0 and winners["b"] > 0, winners)

    # The refusal is a cycle, with a reason; self and cross-project dependencies are refused too; nothing is written.
    a = st.approved_task(ca, p1, "P3-005 self")["id"]
    r = put_deps(ca, a, [a])
    assert record(c, "self dependency refused (422 self_dependency)", r.status == 422 and r.body.get("code") == "self_dependency", r.body)
    x = st.approved_task(ca, p2, "P3-005 other project")["id"]
    r = put_deps(ca, a, [x])
    assert record(c, "cross-project dependency refused (422 cross_project)", r.status == 422 and r.body.get("code") == "cross_project", r.body)
    q = query("select count(*)::int n from engine.dependencies where task_id = %s", [a])[0]["n"]
    assert record(c, "refused sets left no edge", q == 0, q)

    # Longer cycle across three tasks under concurrency: A→B committed, then B→C and C→A raced; at most one wins.
    t1, t2, t3 = (st.approved_task(ca, p1, f"P3-005 tri {k}")["id"] for k in "123")
    assert put_deps(ca, t2, [t1]).status == 200
    res2 = race((ca, t3, t2), (cb, t1, t3))
    assert record(c, "three-node race: exactly one wins, the other is a cycle", sorted(res2) == [200, 422], res2)
    assert record(c, "still acyclic", not has_cycle(p1))
