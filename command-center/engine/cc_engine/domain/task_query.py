"""Grant-scoped task pages and whole-result counts (ADR-0028)."""
from typing import Any

from psycopg import sql

from cc_engine.db.conn import Conn
from cc_engine.domain import service
from cc_engine.domain.stages import FLOW_ORDER

STATE_LABEL = {
    "DRAFT": "草稿", "WAIT_APPROVAL": "待核准", "BLOCKED": "受阻", "READY": "可派工", "LEASED": "已指派", "RUNNING": "執行中",
    "REVIEW_QUEUED": "等待審查", "REVIEWING": "審查中", "VALIDATION_QUEUED": "等待驗證", "VALIDATING": "驗證中",
    "MERGE_PENDING": "等待合併", "DONE": "完成", "HOLD": "暫停", "CANCEL_REQUESTED": "取消中", "CANCELED": "已取消",
    "RECOVERY_PENDING": "復原中", "NEEDS_ATTENTION": "需處理", "FAILED": "失敗",
}

# attempts_one_active_per_task guarantees at most one matching attempt.
_FILTERED = sql.SQL("""
    from engine.tasks t
    join engine.project_grants g on g.project_id = t.project_id and g.user_id = %(user_id)s
    join engine.projects p on p.id = t.project_id
    left join engine.attempts live on live.task_id = t.id and live.state in ('leased', 'running')
    left join engine.agents a on a.id = coalesce(live.agent_id, t.pinned_agent)
        and exists (select 1 from engine.agent_projects ap where ap.agent_id = a.id and ap.project_id = t.project_id)
    left join engine.milestones m on m.id = t.milestone_id and m.project_id = t.project_id
    where (%(projects)s::uuid[] = '{}' or t.project_id = any(%(projects)s::uuid[]))
      and (%(states)s::text[] = '{}' or t.state = any(%(states)s::text[]))
      and (%(priorities)s::int[] = '{}' or t.priority = any(%(priorities)s::int[]))
      and (%(q)s::text is null or strpos(lower(t.title), lower(%(q)s::text)) > 0)
      and ((%(agents)s::uuid[] = '{}' and not %(no_agent)s)
           or a.id = any(%(agents)s::uuid[]) or (%(no_agent)s and a.id is null))
      and ((%(milestones)s::uuid[] = '{}' and not %(no_milestone)s)
           or m.id = any(%(milestones)s::uuid[]) or (%(no_milestone)s and m.id is null))
""")

_GROUPS = {
    "state": sql.SQL("t.state as key, t.state as label"),
    "project": sql.SQL("p.id::text as key, p.name as label"),
    "priority": sql.SQL("t.priority::text as key, t.priority::text as label"),
    "agent": sql.SQL("coalesce(a.id::text, 'none') as key, coalesce(a.unix_user, '未指定') as label"),
    "milestone": sql.SQL("coalesce(m.id::text, 'none') as key, coalesce(m.name, '沒有里程碑') as label"),
}


def page(conn: Conn, filters: dict[str, Any], sort: str, group_by: str | None, limit: int, offset: int) -> dict[str, Any]:
    """Run both statements in the caller's repeatable-read snapshot."""
    result: dict[str, Any] = {}
    summary = sql.SQL("select count(*) as count ") + _FILTERED
    if group_by:
        summary = (sql.SQL("select {}, count(*) as count ").format(_GROUPS[group_by]) + _FILTERED
                   + sql.SQL(" group by 1, 2 order by 2, 1"))
    counts = conn.execute(summary, filters).fetchall()
    if group_by == "state":
        counts.sort(key=lambda g: FLOW_ORDER.index(g["key"]))
        for group in counts:
            group["label"] = STATE_LABEL[group["key"]]
    if group_by:
        result["groups"] = counts
    total = sum(group["count"] for group in counts)

    field = sort.removeprefix("-")
    order = sql.SQL("array_position(%(flow)s::text[], t.state)") if field == "state" else sql.Identifier("t", field)
    direction = sql.SQL("desc") if sort.startswith("-") else sql.SQL("asc")
    statement = (sql.SQL("select t.*, p.name as project_name, a.id as agent_id, a.unix_user as agent_unix_user ")
                 + _FILTERED + sql.SQL(" order by {} {}, t.id limit %(limit)s offset %(offset)s").format(order, direction))
    rows = conn.execute(statement, dict(filters, flow=list(FLOW_ORDER), limit=limit, offset=offset)).fetchall()
    items = [
        dict(service.task_json(row), project_name=row["project_name"], agent_unix_user=row["agent_unix_user"],
             agent_id=str(row["agent_id"]) if row["agent_id"] else None,
             milestone_id=str(row["milestone_id"]) if row["milestone_id"] else None)
        for row in rows
    ]
    end = offset + limit
    return {**result, "items": items, "total": total, "next_cursor": f"p{end}" if end < total else None}
