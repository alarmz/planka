"""Global View snapshot (SPEC §3.3, ADR-0012 §6). Everything is filtered by the caller's project grants first.

progress = DONE ÷ scope, where scope = approved, not canceled, not parent tasks (a parent is a rollup of its children and
is not counted twice). An empty scope has no progress (null → "N/A"), never 0 % or 100 %.
"""
from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from cc_engine.db.conn import Conn
from cc_engine.domain import events, fleet, milestones, service

STATES = ("DRAFT", "WAIT_APPROVAL", "BLOCKED", "READY", "LEASED", "RUNNING", "REVIEW_QUEUED", "REVIEWING", "VALIDATION_QUEUED", "VALIDATING",
          "MERGE_PENDING", "DONE", "HOLD", "CANCEL_REQUESTED", "CANCELED", "RECOVERY_PENDING", "NEEDS_ATTENTION", "FAILED")


def dashboard(conn: Conn, user: dict[str, Any], f: dict[str, Any]) -> dict[str, Any]:
    snapshot = events.head(conn)  # read BEFORE the counts: anything newer is replayed to the client after this snapshot
    rows = conn.execute(
        """select p.id, p.name, p.created_at, g.role,
                  (select jsonb_object_agg(state, n) from (select state, count(*) n from engine.tasks t where t.project_id = p.id
                    group by state) s) counts,
                  (select count(*) from engine.tasks t join engine.approvals a on a.id = t.approval_id and a.decision = 'approve'
                    where t.project_id = p.id and t.state = 'DONE'
                      and not exists (select 1 from engine.tasks c where c.parent_task_id = t.id)) done,
                  (select count(*) from engine.tasks t join engine.approvals a on a.id = t.approval_id and a.decision = 'approve'
                    where t.project_id = p.id and t.state <> 'CANCELED'
                      and not exists (select 1 from engine.tasks c where c.parent_task_id = t.id)) scope,
                  greatest(p.created_at, (select max(updated_at) from engine.tasks t where t.project_id = p.id)) last_updated
             from engine.projects p join engine.project_grants g on g.project_id = p.id and g.user_id = %(u)s
            where (%(project)s::uuid is null or p.id = %(project)s::uuid)
              and (%(state)s::text is null or exists (select 1 from engine.tasks t where t.project_id = p.id and t.state = %(state)s::text))
              and (%(priority)s::int is null or exists (select 1 from engine.tasks t where t.project_id = p.id and t.priority = %(priority)s::int))
              and (%(agent)s::uuid is null or exists (select 1 from engine.agent_projects ap where ap.project_id = p.id and ap.agent_id = %(agent)s::uuid))
              and (%(owner)s::text is null or exists (select 1 from engine.project_grants og join engine.users ou on ou.id = og.user_id
                    where og.project_id = p.id and og.role = 'owner' and ou.username = %(owner)s::text))
            order by p.created_at desc limit 500""",
        {"u": user["id"], "project": f.get("project_id"), "state": f.get("state"), "priority": f.get("priority"), "agent": f.get("agent_id"),
         "owner": f.get("owner")}).fetchall()
    projects = []
    summaries = milestones.summaries(conn, [str(r["id"]) for r in rows])
    for r in rows:
        done, scope = int(r["done"]), int(r["scope"])
        counts = dict(r["counts"] or {})
        projects.append({"id": str(r["id"]), "name": r["name"], "role": r["role"], "counts": counts,
                         **milestones.dashboard_fields(summaries[str(r["id"])]),
                         "progress": (done / scope) if scope else None, "progress_numerator": done, "progress_denominator": scope,
                         "blocked": int(counts.get("BLOCKED", 0)), "needs_attention": int(counts.get("NEEDS_ATTENTION", 0)),
                         "last_updated": service.iso(r["last_updated"])})
    agents = [fleet.agent_json(a) for a in fleet.visible_agents(conn, user)]
    attention = [fleet.attention_json(x) for x in fleet.visible_attentions(conn, user, None)
                 if x["state"] != "resolved" or (x["resolved_at"] and (datetime.now(UTC) - x["resolved_at"]).total_seconds() < 86400)]
    return {"projects": projects, "agents": agents, "attention": attention, "snapshot_version": snapshot}
