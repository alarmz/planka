"""PM-7 planning labels and project health (ADR-0028 §8)."""
from datetime import date
from typing import Any
from zoneinfo import ZoneInfo

from psycopg.errors import UniqueViolation

from cc_engine.db.conn import Conn, must
from cc_engine.domain import service
from cc_engine.domain.errors import ApiError, conflict, not_found

Row = dict[str, Any]
PROJECT_TZ = ZoneInfo("Asia/Taipei")
DUE_DAYS = 3
MIN_PROGRESS = 80


def item(row: Row, today: date) -> Row:
    target = row["target_date"]
    late = max(0, (today - target).days) if target and row["done"] < row["total"] else 0
    return {"id": str(row["id"]), "name": row["name"], "target_date": target.isoformat() if target else None,
            "done": row["done"], "total": row["total"], "overdue": late > 0, "overdue_days": late}


def health(counts: Row, items: list[Row]) -> Row:
    if not counts["active"]:
        return {"health": "inactive", "health_reasons": []}
    late = []
    risks = []
    for key, label in (("attention", "需處理"), ("failed", "失敗")):
        if counts.get(key):
            late.append(f"{counts[key]} 個任務{label}")
    for key, label in (("questions", "提問超過 24 小時未回答"), ("approvals", "核准等待超過 48 小時"),
                       ("blocked", "任務受阻超過 72 小時"), ("held", "任務暫停超過 72 小時")):
        if counts.get(key):
            risks.append(f"{counts[key]} 個{label}")
    for m in items:
        if m["overdue"]:
            late.append(f"里程碑 {m['name']} 已逾期 {m['overdue_days']} 天")
        elif m["target_date"] and (date.fromisoformat(m["target_date"]) - counts["today"]).days <= DUE_DAYS and (
            m["done"] * 100 < MIN_PROGRESS * m["total"]
        ):
            risks.append(f"里程碑 {m['name']} 在 {DUE_DAYS} 天內到期，完成度低於 {MIN_PROGRESS}%")
    return {"health": "off_track" if late else "at_risk" if risks else "on_track", "health_reasons": late + risks}


def summaries(conn: Conn, projects: list[str]) -> dict[str, Row]:
    """Batch both reads for dashboard. Callers supply only granted project IDs."""
    if not projects:
        return {}
    rows = conn.execute("""
        with transitions as (
            select o.aggregate_id, coalesce(max(o.created_at) filter (where o.type='task.transitioned'),
                                            max(o.created_at) filter (where t.state='HOLD' and o.type='task.created')) changed
            from engine.outbox o join engine.tasks t on t.id=o.aggregate_id
            where t.project_id=any(%(ids)s::uuid[]) and t.state in ('HOLD','BLOCKED')
              and o.type in ('task.transitioned','task.created')
            group by o.aggregate_id
        ), stats as (
            select t.project_id,
                count(*) filter (where a.decision='approve' and t.state<>'CANCELED') active,
                count(*) filter (where t.state='FAILED') failed,
                count(*) filter (where t.state='NEEDS_ATTENTION') attention,
                count(*) filter (where t.state='BLOCKED' and x.changed < now()-interval '72 hours') blocked,
                count(*) filter (where t.state='HOLD' and x.changed < now()-interval '72 hours') held
            from engine.tasks t left join engine.approvals a on a.id=t.approval_id
            left join transitions x on x.aggregate_id=t.id
            where t.project_id=any(%(ids)s::uuid[]) group by t.project_id
        )
        select p.id, p.status_note, u.username status_note_by, p.status_note_at, now() observed_at,
               s.active, s.failed, s.attention, s.blocked, s.held,
               (select count(*) from engine.approvals a join engine.tasks t on t.id=a.task_id
                  where a.project_id=p.id and t.project_id=p.id
                  and ((a.id=t.approval_id and t.state='WAIT_APPROVAL') or a.id=t.merge_approval_id)
                  and a.decision='pending' and a.created_at < now()-interval '48 hours') approvals,
               (select count(*) from engine.task_questions q join engine.tasks t on t.id=q.task_id
                  where t.project_id=p.id and q.state='open' and q.asked_at < now()-interval '24 hours') questions
        from engine.projects p left join stats s on s.project_id=p.id left join engine.users u on u.id=p.status_note_by
        where p.id=any(%(ids)s::uuid[])""", {"ids": projects}).fetchall()
    if not rows:
        return {}
    today = rows[0]["observed_at"].astimezone(PROJECT_TZ).date()
    results: dict[str, Row] = {str(r["id"]): {"items": []} for r in rows}
    for m in conn.execute("""
        select m.*, count(a.id) total, count(a.id) filter (where t.state='DONE') done
        from engine.milestones m left join engine.tasks t on t.milestone_id=m.id and t.project_id=m.project_id
          and t.state<>'CANCELED' and not exists (select 1 from engine.tasks c where c.parent_task_id=t.id)
        left join engine.approvals a on a.id=t.approval_id and a.decision='approve'
        where m.project_id=any(%s::uuid[]) group by m.id order by m.target_date nulls last, m.created_at, m.id
        """, [projects]).fetchall():
        results[str(m["project_id"])]["items"].append(item(m, today))
    for row in rows:
        result = results[str(row["id"])]
        result.update(health({**row, "today": today}, result["items"]), status_note=row["status_note"],
                      status_note_by=row["status_note_by"], status_note_at=service.iso(row["status_note_at"]))
    return results


def dashboard_fields(summary: Row) -> Row:
    upcoming = next((m for m in summary["items"] if m["done"] < m["total"]), None)
    return {"health": summary["health"], "health_reasons": summary["health_reasons"], "status_note": summary["status_note"],
            "next_milestone": {k: upcoming[k] for k in ("name", "target_date", "done", "total")} if upcoming else None}


def lookup(conn: Conn, mid: str) -> Row:
    row = conn.execute("select * from engine.milestones where id=%s", [mid]).fetchone()
    if not row:
        raise not_found("milestone")
    return row


def save(conn: Conn, pid: str, body: Row, mid: str | None = None) -> Row:
    name = body["name"].strip() if "name" in body else None
    if name is not None and (not 1 <= len(name) <= 80 or "\x00" in name):
        raise ApiError(400, "validation_failed", "invalid milestone name")
    target = body.get("target_date")
    if target is not None:
        try:
            target = date.fromisoformat(target)
            if target.isoformat() != body["target_date"]:
                raise ValueError
        except ValueError:
            raise ApiError(400, "validation_failed", "invalid target_date") from None
    try:
        if mid is None:
            row = conn.execute("insert into engine.milestones(project_id,name,target_date) values(%s,%s,%s) returning *",
                               [pid, name, target]).fetchone()
        else:
            row = conn.execute("""update engine.milestones set name=coalesce(%s,name),
                                  target_date=case when %s then %s::date else target_date end where id=%s returning *""",
                               [name, "target_date" in body, target, mid]).fetchone()
    except UniqueViolation:
        raise conflict("duplicate_milestone", "milestone name already exists") from None
    if not row:
        raise not_found("milestone")
    return {"id": str(row["id"]), "name": row["name"], "target_date": row["target_date"].isoformat() if row["target_date"] else None}


def delete(conn: Conn, mid: str) -> None:
    if not conn.execute("delete from engine.milestones where id=%s", [mid]).rowcount:
        raise not_found("milestone")


def assign(conn: Conn, task: Row, mid: str | None) -> Row:
    if mid is not None and not conn.execute("select id from engine.milestones where id=%s and project_id=%s for key share",
                                            [mid, task["project_id"]]).fetchone():
        raise ApiError(400, "validation_failed", "invalid milestone_id")
    return must(conn.execute("update engine.tasks set milestone_id=%s where id=%s returning *", [mid, task["id"]]).fetchone())


def set_note(conn: Conn, pid: str, user: Row, note: str) -> Row:
    if len(note) > 500 or "\x00" in note:
        raise ApiError(400, "validation_failed", "invalid note")
    note = note.strip()
    if not note:
        conn.execute("""update engine.projects set status_note=null, status_note_by=null, status_note_at=null
                        where id=%s""", [pid])
        return {"status_note": None, "status_note_by": None, "status_note_at": None}
    row = must(conn.execute("""update engine.projects set status_note=%s,status_note_by=%s,status_note_at=now()
                               where id=%s returning status_note_at""", [note, user["id"], pid]).fetchone())
    return {"status_note": note, "status_note_by": user["username"], "status_note_at": service.iso(row["status_note_at"])}
