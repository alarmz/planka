"""Atomic claim (SPEC §5): pick (agent, READY task) with SELECT ... FOR UPDATE SKIP LOCKED in one short transaction,
create attempt + lease + outbox, move the task READY -> LEASED. Never calls the network inside the transaction.

Mutual exclusion does not rely on the scheduler being single-instance: any number of scheduler processes (and the
runner-claim path) may run this concurrently; the row locks plus the partial unique indexes
attempts_one_active_per_task / leases_one_active_per_agent are the guarantee.
"""
from __future__ import annotations

import hashlib
import secrets
from typing import Any

from cc_engine.db.conn import Conn, must
from cc_engine.domain import fleet, guidance, service
from cc_engine.scheduler.policy import AGING_S

AGENT_FRESH_S = fleet.AGENT_FRESH_S
ACK_TIMEOUT_S = 30


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


# effective priority with aging (ADR-0011 §5): one level per AGING_S of waiting, never below 0
EFFECTIVE_PRIORITY = f"greatest(0, t.priority - floor(extract(epoch from engine.now() - coalesce(t.ready_at, t.created_at)) / {AGING_S}))::int"
ACTIVE_IN_PROJECT = """(select count(*) from engine.attempts x join engine.tasks y on y.id = x.task_id
                         where y.project_id = t.project_id and x.state in ('queued', 'leased', 'running'))"""


def _eligible_agents(conn: Conn, agent_id: Any | None, fresh_s: int) -> list[dict[str, Any]]:
    return conn.execute(
        f"""select a.* from engine.agents a
           where {fleet.AGENT_CAN_CLAIM}
             and (%(agent_id)s::uuid is null or a.id = %(agent_id)s::uuid)
           order by a.heartbeat_at desc, a.id
           for update of a skip locked""", {"fresh_s": fresh_s, "agent_id": agent_id}).fetchall()  # noqa: S608 - constant SQL


# ADR-0012 §5: one queue per stage. dev: READY tasks whose prerequisites are all DONE. review / validation: a different
# identity than every earlier stage of the same task (no self-review), with the stage capability, and only for a task that has
# a candidate (ADR-0013 §1: review/validation check an exact commit; no repository = nothing to review).
STAGE_OF = {"READY": "dev", "REVIEW_QUEUED": "review", "VALIDATION_QUEUED": "validation"}
STAGE_CAPABILITY = {"review": "review", "validation": "validation"}
NEXT_STATE = {"dev": "LEASED", "review": "REVIEWING", "validation": "VALIDATING"}


def _pick_task(conn: Conn, agent: dict[str, Any]) -> dict[str, Any] | None:
    return conn.execute(
        f"""select t.* from engine.tasks t join engine.projects p on p.id = t.project_id
           where exists (select 1 from engine.agent_projects ap where ap.agent_id = %(a)s and ap.project_id = t.project_id)
             and not exists (select 1 from engine.attempts x where x.task_id = t.id and x.state in ('queued', 'leased', 'running'))
             and (p.max_concurrency is null or {ACTIVE_IN_PROJECT} < p.max_concurrency)
             and (
               (t.state = 'READY' and t.capability = any(%(caps)s) and (t.pinned_agent is null or t.pinned_agent = %(a)s)
                and (t.not_before is null or t.not_before <= engine.now())
                and not exists (select 1 from engine.dependencies d join engine.tasks pt on pt.id = d.prerequisite_id
                                where d.task_id = t.id and pt.state <> 'DONE')
                -- ADR-0012 §2 at dispatch too (internal review E8): its revision approved and still the latest one
                and (t.spec_revision_id is null or exists (
                      select 1 from engine.spec_revisions r where r.id = t.spec_revision_id and r.status = 'approved'
                        and not exists (select 1 from engine.spec_revisions r2 where r2.spec_id = r.spec_id and r2.revision > r.revision))))
               or (t.state = 'REVIEW_QUEUED' and 'review' = any(%(caps)s) and t.candidate_sha is not null
                   and not exists (select 1 from engine.attempts x where x.task_id = t.id and x.stage_kind = 'dev' and x.agent_id = %(a)s)
                   -- SPEC §6.2 / ADR-0018 §5: review is cross-provider by default (Claude dev -> Codex review and vice versa);
                   -- with no such reviewer the task stays REVIEW_QUEUED, it is never self-reviewed
                   and not exists (select 1 from engine.attempts x join engine.agents dx on dx.id = x.agent_id
                                   where x.task_id = t.id and x.stage_kind = 'dev' and dx.provider = %(prov)s))
               or (t.state = 'VALIDATION_QUEUED' and 'validation' = any(%(caps)s) and t.candidate_sha is not null
                   and not exists (select 1 from engine.attempts x where x.task_id = t.id and x.stage_kind in ('dev', 'review')
                                   and x.agent_id = %(a)s)))
           order by {EFFECTIVE_PRIORITY} asc, t.ready_at asc nulls last, t.created_at asc, t.id
           limit 1 for update of t skip locked""",  # noqa: S608 - interpolates module constants only
        {"caps": agent["capabilities"], "a": agent["id"], "prov": agent["provider"]}).fetchone()


def _within_limit(conn: Conn, project_id: Any) -> bool:
    """Per-project concurrency, re-checked under the project row lock so concurrent schedulers cannot overshoot."""
    p = must(conn.execute("select max_concurrency from engine.projects where id = %s for update", [project_id]).fetchone())
    if p["max_concurrency"] is None:
        return True
    n = must(conn.execute("""select count(*) n from engine.attempts x join engine.tasks y on y.id = x.task_id
                             where y.project_id = %s and x.state in ('queued', 'leased', 'running')""", [project_id]).fetchone())
    return int(n["n"]) < int(p["max_concurrency"])


def lease(conn: Conn, agent: dict[str, Any], t: dict[str, Any], actor: str, cid: str | None) -> dict[str, Any]:
    """Create attempt + lease for a locked (agent, queued task) pair. Returns the plain fencing token once."""
    stage = STAGE_OF[t["state"]]
    seq = conn.execute("select coalesce(max(seq), 0) + 1 n from engine.attempts where task_id = %s", [t["id"]]).fetchone()
    epoch = conn.execute("select nextval('engine.lease_epoch_seq') e").fetchone()
    seq, epoch = must(seq), must(epoch)
    # ADR-0028 §10: the guidance revision is fixed here, the one place a lease is created (runner claim and scheduler pass alike)
    revision = guidance.snapshot_revision(guidance.current(conn, t["project_id"]))
    att = conn.execute("""insert into engine.attempts (task_id, stage_kind, seq, agent_id, lease_epoch, state, guidance_revision)
                          values (%s, %s, %s, %s, %s, 'leased', %s) returning *""",
                       [t["id"], stage, seq["n"], agent["id"], epoch["e"], revision]).fetchone()
    att = must(att)
    token = secrets.token_urlsafe(32)
    ls = conn.execute("""insert into engine.leases (agent_id, attempt_id, epoch, fencing_token_hash, expires_at)
                         values (%s, %s, %s, %s, engine.now() + make_interval(secs => %s)) returning *""",
                      [agent["id"], att["id"], epoch["e"], token_hash(token), ACK_TIMEOUT_S]).fetchone()
    ls = must(ls)
    service.transition(conn, t, NEXT_STATE[stage], actor, cid)
    service.emit(conn, t["project_id"], att["id"], 1, "attempt.leased", {"task_id": str(t["id"]), "agent_id": str(agent["id"]), "epoch": epoch["e"],
                                                                         "stage_kind": stage}, cid)
    return {"task_id": str(t["id"]), "attempt_id": str(att["id"]), "agent_id": str(agent["id"]), "epoch": int(epoch["e"]),
            "fencing_token": token, "expires_at": service.iso(ls["expires_at"])}


def _plan(conn: Conn, agent: dict[str, Any], actor: str, cid: str | None) -> dict[str, Any] | None:
    p = conn.execute("""select p.id from engine.project_proposals p join engine.users u on u.id=p.proposer_id
                        where p.status='planning' and not u.disabled and
                        (p.project_id is null or (exists (select 1 from engine.agent_projects ap
                         where ap.agent_id=%s and ap.project_id=p.project_id) and exists
                         (select 1 from engine.project_grants g where g.user_id=p.proposer_id
                          and g.project_id=p.project_id and g.role in ('operator','owner'))))
                        and not exists (select 1 from engine.attempts a where a.proposal_id=p.id
                          and a.state in ('queued','leased','running','recovery_pending'))
                        order by p.created_at,p.id limit 1 for update of p skip locked""", [agent["id"]]).fetchone()
    if not p:
        return None
    att = must(conn.execute("""insert into engine.attempts(proposal_id,stage_kind,seq,agent_id,lease_epoch,state)
                               select %s,'plan',count(*)+1,%s,nextval('engine.lease_epoch_seq'),'leased'
                               from engine.attempts where proposal_id=%s returning id,lease_epoch""", [p["id"], agent["id"], p["id"]]).fetchone())
    token = secrets.token_urlsafe(32)
    ls = must(conn.execute("""insert into engine.leases(agent_id,attempt_id,epoch,fencing_token_hash,expires_at)
                              values (%s,%s,%s,%s,engine.now()+make_interval(secs => %s)) returning expires_at""",
                           [agent["id"], att["id"], att["lease_epoch"], token_hash(token), ACK_TIMEOUT_S]).fetchone())
    service.audit(conn, actor, "planning.lease", f"proposal:{p['id']}", "ok", cid)
    return {"task_id": None, "agent_id": str(agent["id"]), "attempt_id": str(att["id"]), "epoch": att["lease_epoch"],
            "fencing_token": token, "expires_at": service.iso(ls["expires_at"])}


def schedule(conn: Conn, actor: str, agent_id: Any | None = None, fresh_s: int = AGENT_FRESH_S, cid: str | None = None) -> list[dict[str, Any]]:
    """One scheduler pass inside the caller's transaction. Returns the leases created (with plain tokens)."""
    out = []
    for agent in _eligible_agents(conn, agent_id, fresh_s):
        if "plan" in agent["capabilities"]:
            if work := _plan(conn, agent, actor, cid):
                out.append(work)
                continue
            agent = {**agent, "capabilities": [c for c in agent["capabilities"] if c != "plan"]}
            if not agent["capabilities"]:
                continue
        t = _pick_task(conn, agent)
        if t is None or not _within_limit(conn, t["project_id"]):
            continue
        out.append(lease(conn, agent, t, actor, cid))
    return out


def wait_reasons(conn: Conn, fresh_s: int = AGENT_FRESH_S, project_ids: list[Any] | None = None) -> int:
    """Refresh READY wait reasons and sweep pin attentions during the global scheduler pass."""
    rows = conn.execute(
        f"""select t.id, t.wait_reason old,
              case
                when t.not_before is not null and t.not_before > engine.now() then 'retry_backoff'
                when p.max_concurrency is not null and {ACTIVE_IN_PROJECT} >= p.max_concurrency then 'project_concurrency_limit'
                when t.pinned_agent is not null and not {fleet.PINNED_AVAILABLE} then 'pinned_agent_unavailable'
                when not exists (
                  select 1 from engine.agents a join engine.agent_projects ap on ap.agent_id = a.id and ap.project_id = t.project_id
                  where t.capability = any(a.capabilities)) then 'capability_unavailable'
                when not exists (
                  select 1 from engine.agents a join engine.agent_projects ap on ap.agent_id = a.id and ap.project_id = t.project_id
                  where t.capability = any(a.capabilities)
                    and (t.pinned_agent is null or a.id = t.pinned_agent)
                    and {fleet.AGENT_IDLE}) then 'no_idle_agent'
              end as reason
           from engine.tasks t join engine.projects p on p.id = t.project_id
           where t.state = 'READY' and (%(projects)s::uuid[] is null or t.project_id = any(%(projects)s::uuid[]))""",  # noqa: S608 - constant SQL
        {"fresh_s": fresh_s, "projects": project_ids}).fetchall()
    changed = [r for r in rows if r["reason"] != r["old"]]
    for r in changed:
        conn.execute("update engine.tasks set wait_reason = %s where id = %s and state = 'READY'", [r["reason"], r["id"]])
    if project_ids is None:
        fleet.pin_wait_due(conn)
    return len(changed)
