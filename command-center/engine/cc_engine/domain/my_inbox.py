"""PM-5. Compute actionable items and read state in one statement snapshot."""
from collections.abc import Iterable
from typing import Any

from cc_engine.db.conn import Conn
from cc_engine.domain import fleet, service
from cc_engine.domain.errors import not_found

# The question predicate matches list_questions in api/app.py. The grants CTE
# deliberately excludes viewers, even if they administer the fleet.
ITEMS = """
with grants as (
    select project_id, role from engine.project_grants
    where user_id = %(uid)s and role in ('owner', 'operator')
), work as (
    select t.id, t.project_id, t.title, t.state, t.created_by, t.approval_id, t.merge_approval_id, t.updated_at, g.role
    from engine.tasks t join grants g on g.project_id = t.project_id
    where t.state in ('HOLD', 'WAIT_APPROVAL', 'NEEDS_ATTENTION') or t.merge_approval_id is not null
), held_since as (
    select e.aggregate_id, max(e.created_at) as since
    from engine.outbox e join work t on t.id = e.aggregate_id and t.state = 'HOLD'
    where e.type = 'task.created' or (e.type = 'task.transitioned' and e.payload ->> 'to' = 'HOLD')
    group by e.aggregate_id
), pending(item_key, type, title, project_id, task_id, since, link) as (
    select 'question:' || q.id, 'question', t.title, t.project_id, t.id, q.asked_at, '/tasks/' || t.id
    from work t join engine.task_questions q on q.task_id = t.id
    where t.state = 'NEEDS_ATTENTION' and q.state = 'open' and (t.role = 'owner' or not q.requires_owner)
    union all
    select 'spec:' || r.id, 'spec_approval', s.title, s.project_id, null, r.created_at, '/specs/' || s.id
    from engine.specs s join grants g on g.project_id = s.project_id
    join engine.spec_revisions r on r.spec_id = s.id
    where g.role = 'owner' and r.status = 'draft' and r.created_by is distinct from %(uid)s
      and not exists (select 1 from engine.spec_revisions newer where newer.spec_id = s.id and newer.revision > r.revision)
      and not exists (select 1 from engine.approvals a where a.subject = 'spec_revision:' || r.id and a.decision = 'reject')
    union all
    select 'task-approval:' || a.id, 'task_approval', t.title, t.project_id, t.id, a.created_at, '/tasks/' || t.id
    from work t join engine.approvals a on a.id = t.approval_id
    where t.role = 'owner' and t.state = 'WAIT_APPROVAL' and a.decision = 'pending' and t.created_by is distinct from %(uid)s
    union all
    select 'release:' || t.id, 'release', t.title, t.project_id, t.id, coalesce(h.since, t.updated_at), '/tasks/' || t.id
    from work t join engine.approvals a on a.id = t.approval_id
    left join held_since h on h.aggregate_id = t.id
    where t.state = 'HOLD' and a.decision = 'approve'
    union all
    select 'merge:' || a.id, 'merge_approval', t.title, t.project_id, t.id, a.created_at, '/tasks/' || t.id
    from work t join engine.approvals a on a.id = t.merge_approval_id
    where t.role = 'owner' and a.decision = 'pending'
    union all
    select 'attention:' || x.id, 'attention', x.message, g.project_id, t.id,
           case when x.reopened_count > 0 then x.last_seen_at else x.created_at end,
           coalesce('/tasks/' || t.id, '/agents')
    -- Agent faults require fleet_admin even on a project. Only expose granted links.
    from engine.attentions x left join engine.project_grants g on g.project_id = x.project_id and g.user_id = %(uid)s
    left join engine.tasks t on t.id = x.task_id and t.project_id = g.project_id
    where x.kind <> 'question' and x.state <> 'resolved'
      and ((x.agent_id is null and g.role in ('owner', 'operator')) or (x.agent_id is not null and %(admin)s))
)
select i.*, p.name as project_name, (r.read_at is null or r.read_at < i.since) as unread
from pending i left join engine.projects p on p.id = i.project_id
left join engine.inbox_reads r on r.user_id = %(uid)s and r.item_key = i.item_key
order by i.since desc, i.item_key
"""

Row = dict[str, Any]
FILTERS = {"approval": {"spec_approval", "task_approval", "merge_approval"},
           "question": {"question"}, "release": {"release"}, "attention": {"attention"}}


def page(rows: list[Row], kind: str | None) -> Row:
    matches = [r for r in rows if kind is None or r["type"] in FILTERS[kind]]
    items = []
    for row in matches[:200]:
        item = dict(row)
        item["key"] = item.pop("item_key")
        item["since"] = service.iso(row["since"])
        items.append(item)
    return {"items": items, "unread_count": sum(r["unread"] for r in matches)}


def select_keys(visible: Iterable[str], requested: list[str] | None) -> set[str]:
    allowed = set(visible)
    if requested is None:
        return allowed
    keys = set(requested)
    if not keys <= allowed:
        raise not_found("inbox item")
    return keys


def _rows(conn: Conn, user: Row) -> list[Row]:
    return conn.execute(ITEMS, {"uid": user["id"], "admin": fleet.is_fleet_admin(conn, user)}).fetchall()


def inbox(conn: Conn, user: Row, kind: str | None, cid: str) -> Row:
    rows = _rows(conn, user)
    # A filtered or truncated response must never clear other read marks.
    removed = conn.execute("""delete from engine.inbox_reads where user_id = %s and read_at <= now()
                              and not (item_key = any(%s::text[]))""", [user["id"], [r["item_key"] for r in rows]])
    if removed.rowcount:
        service.audit(conn, f"user:{user['username']}", "inbox.cleanup", f"inbox:{user['id']}", "ok", cid)
    return page(rows, kind)


def mark(conn: Conn, user: Row, requested: list[str] | None, read: bool, cid: str) -> Row:
    visible = {r["item_key"]: r["since"] for r in _rows(conn, user)}
    keys = sorted(select_keys(visible, requested))
    if read:
        # The question clock may be ahead of wall time on a test stack.
        conn.execute("""insert into engine.inbox_reads(user_id, item_key, read_at)
                        select %s, k, greatest(clock_timestamp(), since)
                        from unnest(%s::text[], %s::timestamptz[]) as marks(k, since)
                        on conflict (user_id, item_key) do update set read_at = excluded.read_at""",
                     [user["id"], keys, [visible[k] for k in keys]])
    else:
        conn.execute("delete from engine.inbox_reads where user_id = %s and item_key = any(%s::text[])", [user["id"], keys])
    service.audit(conn, f"user:{user['username']}", "inbox.read" if read else "inbox.unread", f"inbox:{user['id']}", "ok", cid)
    return {"marked": len(keys)}
