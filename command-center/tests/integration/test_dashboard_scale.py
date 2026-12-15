"""The Global View snapshot (/dashboard) must stay fast as a project's history grows. On master d8bea163 the ccs1 stack had
~1760 projects / ~7100 tasks and every snapshot took ~2 s: engine.tasks had no index on project_id or parent_task_id, so the
per-project counts scanned the whole table 4x500 times. The SSE client re-reads the snapshot on every event, so P3-007 missed
its 10 s live-update window (run 15d436be). Not an acceptance case (see test_review_batch1 docstring)."""
from __future__ import annotations

import time

from cc_testkit.dbq import query
from cc_testkit.stack import Stack


def _indexed_on(table: str, column: str) -> bool:
    rows = query("""select a.attname from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
                    join pg_attribute a on a.attrelid = c.oid and a.attnum = i.indkey[0]
                    where n.nspname = 'engine' and c.relname = %s""", [table])
    return any(r["attname"] == column for r in rows)


def test_tasks_are_indexed_for_per_project_and_parent_lookups():
    assert _indexed_on("tasks", "project_id"), "engine.tasks needs an index led by project_id"
    assert _indexed_on("tasks", "parent_task_id"), "engine.tasks needs an index led by parent_task_id"


def test_dashboard_snapshot_is_fast_at_the_stack_s_current_size():
    n = query("select count(*) n from engine.projects")[0]["n"]
    op = Stack().engine_as("operator")
    took = []
    for _ in range(3):
        t = time.perf_counter()
        r = op.get("/api/v1/dashboard")
        took.append(time.perf_counter() - t)
        assert r.status == 200, r.body
    assert min(took) < 0.5, f"/dashboard took {min(took):.2f}s (best of 3) with {n} projects"
