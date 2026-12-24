"""PM-6 Insights (ADR-0028 §7): flow numbers computed live from rows the Engine already records. No summary tables.

Definitions (docs/dev/tickets/pm/PM-6.md, also shown on the page):
- Range: tasks that *became* DONE in the period (summary, stages); attempts that *ended* in the period (agents); pipelines
  that *ended* in the period (CI failure rate); approvals decided / questions answered in the period (waiting on people).
- Lead time: task created -> DONE.
- Time per stage: the six stages of domain/stages.py; a task's time in every state of a stage is summed (rework included).
  RECOVERY_PENDING counts in the stage of the state before it; NEEDS_ATTENTION, FAILED, CANCEL_REQUESTED and CANCELED count in none.
- First pass: exactly one `succeeded` dev attempt and no `changes_requested` / `fail` verdict.
- A number with no sample is None (the page shows「—」), never 0 or 100%.

Every time is a wall-clock column on the row (outbox.created_at, approvals, attempts, task_questions, ci_pipelines.updated_at),
never the test clock. Only projects the caller holds a grant for are read."""
from __future__ import annotations

import statistics
from collections import Counter
from collections.abc import Iterable, Mapping, Sequence
from datetime import datetime, timedelta
from typing import Any

from cc_engine.db.conn import Conn, must
from cc_engine.domain import stages
from cc_engine.domain.errors import ApiError
from cc_engine.domain.service import iso

DAYS = (7, 30, 90)
DEFAULT_DAYS = 30
FINAL_PIPELINE_STATES = ("success", "failed", "canceled", "skipped")  # adapters/git_gitlab.FINAL_PIPELINE_STATES
NEGATIVE_VERDICTS = frozenset({"changes_requested", "fail"})
AGENT_STAGES = ("dev", "review", "validation")
_STAGE_OK = {"dev": ("succeeded", "state", "succeeded"), "review": ("accept", "verdict", "accept"), "validation": ("pass", "verdict", "pass")}

Transition = tuple[datetime, str, str]  # (at, from, to)


# ---------------------------------------------------------------- pure functions
def parse_days(raw: str | None) -> int:
    """`days` query parameter: 7, 30 or 90 (missing -> 30). Anything else is a 400."""
    if raw is None:
        return DEFAULT_DAYS
    if raw.isdigit() and int(raw) in DAYS:
        return int(raw)
    raise ApiError(400, "validation_failed", "days must be 7, 30 or 90", {"field": "days", "allowed": list(DAYS)})


def median(values: Sequence[float]) -> float | None:
    return statistics.median(values) if values else None


def _seconds(v: float | None) -> int | None:
    return None if v is None else round(v)


def rate(num: int, den: int, digits: int = 4) -> float | None:
    return None if den == 0 else round(num / den, digits)


def _stage_of(state: str, before: str | None) -> str | None:
    if state == "RECOVERY_PENDING":  # it can happen in dev, review or validation: it belongs to where it came from
        return None if before is None or before == "RECOVERY_PENDING" else stages.STAGE_OF.get(before)
    return stages.STAGE_OF.get(state)


def stage_seconds(created_at: datetime, transitions: Sequence[Transition]) -> dict[str, float]:
    """Seconds a task spent in each stage, from its creation to its last transition. Stages with no time are absent."""
    out: dict[str, float] = {}
    if not transitions:
        return out
    state, since, before = transitions[0][1], created_at, None
    for at, _frm, to in transitions:
        stage = _stage_of(state, before)
        span = (at - since).total_seconds()
        if stage is not None and stage != "done" and span > 0:
            out[stage] = out.get(stage, 0.0) + span
        before, state, since = state, to, at
    return out


def stage_rows(per_task: Iterable[Mapping[str, float]]) -> list[dict[str, Any]]:
    """One row per stage of stages.STAGES (in flow order): median of the per-task sums and how many tasks had time there."""
    tasks = list(per_task)
    rows = []
    for key, label, _states in stages.STAGES:
        values = [t[key] for t in tasks if key in t]
        rows.append({"stage": key, "label": label, "median_s": _seconds(median(values)), "samples": len(values)})
    return rows


def dev_successes(attempts: Iterable[Mapping[str, Any]]) -> int:
    return sum(1 for a in attempts if a["stage_kind"] == "dev" and a["state"] == "succeeded")


def is_first_pass(attempts: Sequence[Mapping[str, Any]]) -> bool:
    """Infrastructure retries (failed: 429, lease lost ...) and needs_input never count; CI rework adds a succeeded dev attempt."""
    return dev_successes(attempts) == 1 and not any(a.get("verdict") in NEGATIVE_VERDICTS for a in attempts)


def ci_failure_rate(statuses: Sequence[str]) -> float | None:
    """Share of `failed` among ended pipelines; None without any."""
    return rate(sum(1 for s in statuses if s == "failed"), len(statuses))


def summary(done: Sequence[Mapping[str, Any]], ci_statuses: Sequence[str]) -> dict[str, Any]:
    """`done`: one entry per task that became DONE, {lead_s, attempts}."""
    n = len(done)
    return {"done": n,
            "lead_time_median_s": _seconds(median([d["lead_s"] for d in done])),
            "first_pass_rate": rate(sum(1 for d in done if is_first_pass(d["attempts"])), n),
            "avg_dev_attempts": None if n == 0 else round(sum(dev_successes(d["attempts"]) for d in done) / n, 2),
            "ci_failure_rate": ci_failure_rate(ci_statuses)}


def agent_rows(attempts: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Attempts (with agent_id, unix_user, provider) -> one row per agent, counts only; most dev attempts first."""
    agents: dict[str, dict[str, Any]] = {}
    failures: dict[str, Counter[str]] = {}
    for a in attempts:
        kind = a["stage_kind"]
        if kind not in AGENT_STAGES or a.get("agent_id") is None:
            continue
        aid = str(a["agent_id"])
        row = agents.get(aid)
        if row is None:
            row = agents[aid] = {"agent_id": aid, "unix_user": a["unix_user"], "provider": a["provider"],
                                 **{k: {"attempts": 0, _STAGE_OK[k][0]: 0} for k in AGENT_STAGES}, "failures": {}}
            failures[aid] = Counter()
        ok_key, column, ok_value = _STAGE_OK[kind]
        row[kind]["attempts"] += 1
        if a.get(column) == ok_value:
            row[kind][ok_key] += 1
        if a.get("failure_class"):
            failures[aid][str(a["failure_class"])] += 1
    for aid, row in agents.items():
        row["failures"] = dict(failures[aid].most_common())
    return sorted(agents.values(), key=lambda r: (-r["dev"]["attempts"], r["unix_user"], r["agent_id"]))


# ---------------------------------------------------------------- reading rows
def visible_projects(conn: Conn, user_id: Any, wanted: Sequence[str] | None) -> list[Any]:
    """Projects the user holds a grant for, narrowed to `wanted` when given. Unknown and forbidden ids simply drop out."""
    if wanted:
        rows = conn.execute("select project_id from engine.project_grants where user_id = %s and project_id = any(%s::uuid[])",
                            [user_id, list(wanted)]).fetchall()
    else:
        rows = conn.execute("select project_id from engine.project_grants where user_id = %s", [user_id]).fetchall()
    return [r["project_id"] for r in rows]


def _done_tasks(conn: Conn, pids: list[Any], start: datetime, end: datetime) -> list[dict[str, Any]]:
    tasks = conn.execute("""select t.id, t.created_at, max(o.created_at) done_at
                            from engine.outbox o join engine.tasks t on t.id = o.aggregate_id
                            where o.type = 'task.transitioned' and o.payload->>'to' = 'DONE'
                              and o.created_at > %s and o.created_at <= %s and t.project_id = any(%s)
                            group by t.id, t.created_at""", [start, end, pids]).fetchall()
    if not tasks:
        return []
    ids = [t["id"] for t in tasks]
    moves: dict[Any, list[Transition]] = {i: [] for i in ids}
    for r in conn.execute("""select aggregate_id, created_at, payload->>'from' frm, payload->>'to' dst from engine.outbox
                             where type = 'task.transitioned' and aggregate_id = any(%s)
                             order by aggregate_id, created_at, aggregate_version""", [ids]).fetchall():
        moves[r["aggregate_id"]].append((r["created_at"], r["frm"], r["dst"]))
    attempts: dict[Any, list[dict[str, Any]]] = {i: [] for i in ids}
    for r in conn.execute("""select task_id, stage_kind, state, verdict, failure_class from engine.attempts
                             where task_id = any(%s)""", [ids]).fetchall():
        attempts[r["task_id"]].append(dict(r))
    out = []
    for t in tasks:
        timeline = [m for m in moves[t["id"]] if m[0] <= t["done_at"]]  # up to its (last) completion
        out.append({"lead_s": max(0.0, (t["done_at"] - t["created_at"]).total_seconds()),
                    "stages": stage_seconds(t["created_at"], timeline), "attempts": attempts[t["id"]]})
    return out


def _gaps(conn: Conn, sql: str, params: list[Any]) -> int | None:
    return _seconds(median([float(r["s"]) for r in conn.execute(sql, params).fetchall()]))


def waiting_on_people(conn: Conn, pids: list[Any], start: datetime, end: datetime) -> dict[str, int | None]:
    approval = """select extract(epoch from decided_at - created_at) s from engine.approvals
                  where project_id = any(%s) and decision = 'approve' and decided_at > %s and decided_at <= %s and subject like %s"""
    return {"approval_median_s": _gaps(conn, approval, [pids, start, end, "task:%"]),
            "merge_approval_median_s": _gaps(conn, approval, [pids, start, end, "merge:%"]),
            "question_answer_median_s": _gaps(conn, """select extract(epoch from q.answered_at - q.asked_at) s
                                                       from engine.task_questions q join engine.tasks t on t.id = q.task_id
                                                       where t.project_id = any(%s) and q.state = 'answered'
                                                         and q.answered_at > %s and q.answered_at <= %s""", [pids, start, end])}


def compute(conn: Conn, user_id: Any, project_ids: Sequence[str] | None, days: int) -> dict[str, Any]:
    end: datetime = must(conn.execute("select now() t").fetchone())["t"]
    start = end - timedelta(days=days)
    pids = visible_projects(conn, user_id, project_ids)
    done = _done_tasks(conn, pids, start, end) if pids else []
    ci = [r["status"] for r in conn.execute("""select c.status from engine.ci_pipelines c join engine.tasks t on t.id = c.task_id
                                               where t.project_id = any(%s) and c.status = any(%s)
                                                 and c.updated_at > %s and c.updated_at <= %s""",
                                            [pids, list(FINAL_PIPELINE_STATES), start, end]).fetchall()] if pids else []
    ended = conn.execute("""select a.agent_id, g.unix_user, g.provider, a.stage_kind, a.state, a.verdict, a.failure_class
                            from engine.attempts a join engine.tasks t on t.id = a.task_id join engine.agents g on g.id = a.agent_id
                            where t.project_id = any(%s) and a.finished_at > %s and a.finished_at <= %s
                              and a.stage_kind = any(%s)""", [pids, start, end, list(AGENT_STAGES)]).fetchall() if pids else []
    return {"range": {"from": iso(start), "to": iso(end)},
            "summary": summary(done, ci),
            "stages": stage_rows(d["stages"] for d in done),
            "agents": agent_rows(ended),
            "waiting_on_people": waiting_on_people(conn, pids, start, end) if pids else
            {"approval_median_s": None, "merge_approval_median_s": None, "question_answer_median_s": None}}
