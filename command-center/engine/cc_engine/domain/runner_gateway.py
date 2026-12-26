"""Runner gateway (SPEC §5.1, §6.1): claim, ACK, fenced events, heartbeat, finish, lease expiry.

A runner identity may touch only its own attempts. Every write is fenced: the active lease of the attempt must match
the caller's agent, epoch and fencing token. Exit 0 alone never means success; finish never makes a task DONE.
"""
from __future__ import annotations

import os
import secrets
from typing import Any

from psycopg.types.json import Jsonb

from cc_engine.db.conn import Conn, must
from cc_engine.domain import fleet, gitflow, gitlab_flow, guidance, pipeline, planning, questions, service
from cc_engine.domain.errors import ApiError, conflict, not_found
from cc_engine.scheduler import claim

HEARTBEAT_S = int(os.environ.get("CC_HEARTBEAT_S", "15"))  # isolated test stack: 5 (ADR-0011 §2)
LEASE_S = 60
NO_SPEC_DIGEST = "0" * 64  # S1 tasks have no approved spec revision yet (Spec Studio arrives in S3)
NO_BASE_SHA = "0" * 40     # S1 has no repo binding (Git integration service arrives in S4)


def touch_agent(conn: Conn, agent_id: Any) -> None:
    # a runner that is back after `runner-ctl stop` (offline) is idle again; isolation states are kept
    conn.execute("""update engine.agents set heartbeat_at = engine.now(), state = case when state = 'offline' then 'idle' else state end
                    where id = %s""", [agent_id])


def envelope(c: dict[str, Any], t: dict[str, Any], agent: dict[str, Any], git: dict[str, Any] | None = None) -> dict[str, Any]:
    g = git or {}
    return {"task_id": c["task_id"], "attempt_id": c["attempt_id"], "epoch": c["epoch"], "spec_digest": NO_SPEC_DIGEST,
            "instructions_ref": f"instr:{service.task_digest(t)}", "allowed_repo": g.get("allowed_repo", gitflow.NO_REPO),
            "allowed_ref": f"agent/{c['task_id']}/{c['attempt_id']}", "base_sha": g.get("base_sha") or NO_BASE_SHA,
            **({"candidate_sha": g["candidate_sha"]} if g.get("candidate_sha") else {}), "stage_kind": c.get("stage_kind", "dev"),
            "capabilities": sorted(set(agent["capabilities"])),
            "deadlines": {"ack_s": claim.ACK_TIMEOUT_S, "heartbeat_s": HEARTBEAT_S, "lease_s": LEASE_S, "inactivity_s": t.get("inactivity_s", 600),
                          "total_s": t.get("total_s", 5400)},
            "budget": {"max_attempts": t["retry_budget"], "max_tokens": None, "max_cost_usd": None}}


def runner_claim(conn: Conn, agent: dict[str, Any], cid: str) -> dict[str, Any] | None:
    """Return the agent's un-ACKed lease (fencing token rotated, epoch unchanged) or schedule new work for it."""
    touch_agent(conn, agent["id"])
    cur = conn.execute("""select l.*, a.task_id, a.state attempt_state from engine.leases l join engine.attempts a on a.id = l.attempt_id
                          where l.agent_id = %s and l.released_at is null for update of l""", [agent["id"]]).fetchone()
    if cur is not None:
        if cur["attempt_state"] != "leased":
            raise conflict("version_conflict", "agent already holds a running attempt", attempt_id=str(cur["attempt_id"]))
        token = secrets.token_urlsafe(32)  # only the hash is stored; re-delivery rotates it so an older holder is fenced out
        conn.execute("update engine.leases set fencing_token_hash = %s where id = %s", [claim.token_hash(token), cur["id"]])
        c = {"task_id": str(cur["task_id"]), "attempt_id": str(cur["attempt_id"]), "epoch": int(cur["epoch"]), "fencing_token": token,
             "expires_at": service.iso(cur["expires_at"])}
    else:
        got = claim.schedule(conn, actor=f"runner:{agent['id']}", agent_id=agent["id"], fresh_s=claim.AGENT_FRESH_S, cid=cid)
        if not got:  # explain at once why this agent's projects still have READY work it could not take (ADR-0011 §5)
            pids = [r["project_id"] for r in conn.execute("select project_id from engine.agent_projects where agent_id = %s", [agent["id"]]).fetchall()]
            claim.wait_reasons(conn, project_ids=pids)
            return None
        c = got[0]
    att = must(conn.execute("select * from engine.attempts where id = %s", [c["attempt_id"]]).fetchone())
    if att["stage_kind"] == "plan":
        p = planning.get(conn, att["proposal_id"])
        fields: dict[str, Any] = {"allowed_repo": gitflow.NO_REPO}
        if p["project_id"]:
            # Reuse main snapshot reads only. Never call the candidate or push path.
            subject = {"project_id": p["project_id"]}
            pinned = gitflow.pin_attempt(conn, {**att, "stage_kind": "dev"}, subject)
            fields = gitflow.envelope_fields(conn, pinned, subject)
        return {**{k: c[k] for k in ("attempt_id", "epoch", "fencing_token", "expires_at")},
                "envelope": {"stage_kind": "plan", "proposal_id": str(p["id"]), "capabilities": ["plan"],
                             "allowed_repo": fields["allowed_repo"], "base_sha": fields.get("base_sha"), "workspace": "read-only",
                             "deadlines": {"ack_s": claim.ACK_TIMEOUT_S, "heartbeat_s": HEARTBEAT_S, "lease_s": LEASE_S,
                                           "inactivity_s": 600, "total_s": 5400}, "budget": {"max_attempts": 3}}}
    t = conn.execute("select * from engine.tasks where id = %s", [c["task_id"]]).fetchone()
    t = must(t)
    att = gitflow.pin_attempt(conn, att, t)  # ADR-0013 §1: dev works from main, review/validation from the exact candidate
    c["stage_kind"] = att["stage_kind"]
    work = envelope(c, t, agent, gitflow.envelope_fields(conn, att, t))
    if att["stage_kind"] == "dev" and (answers := questions.clarifications(conn, t)):
        work["clarifications"] = answers
    return {"attempt_id": c["attempt_id"], "epoch": c["epoch"], "fencing_token": c["fencing_token"], "expires_at": c["expires_at"],
            "envelope": work}


def source(conn: Conn, agent: dict[str, Any], attempt_id: Any, body: dict[str, Any]) -> dict[str, Any]:
    """Fenced read of the attempt's source bundle (ADR-0013 §1): only the lease holder, only while the attempt is live."""
    touch_agent(conn, agent["id"])
    f = _fenced(conn, agent, attempt_id, body["epoch"], body["fencing_token"])
    att = f["attempt"]
    if att["state"] not in ("leased", "running"):
        raise conflict("version_conflict", "attempt is not live", attempt_state=att["state"])
    if att["stage_kind"] == "plan":
        p = planning.get(conn, att["proposal_id"])
        if not p["project_id"] or not att["base_sha"]:
            raise conflict("no_repository", "no planning snapshot")
        _extend(conn, f["lease"]["id"])
        return gitflow.source(conn, {**att, "stage_kind": "dev"}, {"project_id": p["project_id"]})
    t = must(conn.execute("select * from engine.tasks where id = %s", [att["task_id"]]).fetchone())
    _extend(conn, f["lease"]["id"])
    return gitflow.source(conn, att, t)


def instructions(conn: Conn, agent: dict[str, Any], attempt_id: Any, body: dict[str, Any]) -> dict[str, Any]:
    """Fenced read of what a live agent has to know (ADR-0027): the task, its approved specification, and for a dev
    rework the findings of the last negative review/validation. Only the lease holder, only while the attempt is live."""
    touch_agent(conn, agent["id"])
    f = _fenced(conn, agent, attempt_id, body["epoch"], body["fencing_token"])
    att = f["attempt"]
    if att["state"] not in ("leased", "running"):
        raise conflict("version_conflict", "attempt is not live", attempt_state=att["state"])
    if att["stage_kind"] == "plan":
        _extend(conn, f["lease"]["id"])
        proposal = planning.get(conn, att["proposal_id"], True)
        if proposal["status"] == "rejected":
            reason = "cancel"
        else:
            try:
                return planning.instructions(conn, proposal)
            except ApiError as exc:
                reason = exc.code
                planning.record_failure(conn, proposal, att, reason, terminal=True)
        # Return a fenced terminal response so the transaction commits the failure.
        planning.finish_attempt(conn, att, {"exit_code": 1}, reason, str(attempt_id))
        return {"stage_kind": "plan", "failure_class": reason}
    t = must(conn.execute("select * from engine.tasks where id = %s", [att["task_id"]]).fetchone())
    project = must(conn.execute("select name from engine.projects where id = %s", [t["project_id"]]).fetchone())
    spec = None
    if t["spec_revision_id"]:
        r = conn.execute("select revision, content_markdown from engine.spec_revisions where id = %s", [t["spec_revision_id"]]).fetchone()
        if r:
            spec = {"revision": r["revision"], "markdown": r["content_markdown"]}
    rework = None
    if att["stage_kind"] == "dev":  # the newest finished review/validation decides: only a negative one is work to redo
        last = conn.execute("""select stage_kind, verdict, findings from engine.attempts where task_id = %s
                               and stage_kind in ('review', 'validation') and verdict is not null
                               order by seq desc limit 1""", [t["id"]]).fetchone()
        if last and last["verdict"] in ("changes_requested", "fail"):
            rework = {"stage_kind": last["stage_kind"], "verdict": last["verdict"], "findings": last["findings"] or []}
    ci = gitlab_flow.ci_failure(conn, t["id"]) if att["stage_kind"] == "dev" else None
    _extend(conn, f["lease"]["id"])
    revision = att["guidance_revision"]
    snapshot = guidance.at(conn, t["project_id"], revision) if revision is not None else None
    return {"guidance": snapshot, "ci_failure": ci, "task_id": str(t["id"]), "title": t["title"], "project": project["name"], "stage_kind": att["stage_kind"],
            "capability": t["capability"], "requirement_ids": list(t["requirement_ids"] or []), "spec": spec, "rework": rework,
            "clarifications": questions.clarifications(conn, t)}  # every stage: an answer is part of the requirement


def _fenced(conn: Conn, agent: dict[str, Any], attempt_id: Any, epoch: int, token: str | None) -> dict[str, Any]:
    att = conn.execute("select * from engine.attempts where id = %s for update", [attempt_id]).fetchone()
    if not att or att["agent_id"] != agent["id"]:
        raise not_found("attempt")  # another identity's attempt is invisible, not forbidden
    ls = conn.execute("select * from engine.leases where attempt_id = %s for update", [attempt_id]).fetchone()
    if ls is None or ls["released_at"] is not None:
        raise conflict("version_conflict", "lease is no longer active", attempt_state=att["state"])
    if int(epoch) != int(ls["epoch"]) or (token is not None and claim.token_hash(token) != ls["fencing_token_hash"]):
        raise conflict("version_conflict", "stale epoch or fencing token", current_epoch=int(ls["epoch"]))
    return {"attempt": att, "lease": ls}


def _extend(conn: Conn, lease_id: Any) -> None:
    conn.execute("update engine.leases set expires_at = engine.now() + make_interval(secs => %s) where id = %s", [LEASE_S, lease_id])


def control(att: dict[str, Any]) -> dict[str, Any] | None:
    """Stop request for the runner (ADR-0011 §6): cancel, no_progress or deadline_exceeded."""
    return {"action": "stop", "reason": att["stop_reason"]} if att.get("stop_reason") else None


def heartbeat(conn: Conn, agent: dict[str, Any], attempt_id: Any, body: dict[str, Any]) -> dict[str, Any]:
    touch_agent(conn, agent["id"])
    f = _fenced(conn, agent, attempt_id, body["epoch"], body["fencing_token"])
    _extend(conn, f["lease"]["id"])
    return {"ok": True, "control": control(f["attempt"])}


def events(conn: Conn, agent: dict[str, Any], attempt_id: Any, evs: list[dict[str, Any]], cid: str, token: str) -> dict[str, Any]:
    """Fenced, monotonic seq. A resent identical event is accepted idempotently; a gap or a changed resend is 409."""
    touch_agent(conn, agent["id"])
    if not evs:
        return {"accepted": 0}
    epochs = {int(e["epoch"]) for e in evs}
    if len(epochs) != 1 or any(str(e["attempt_id"]) != str(attempt_id) for e in evs):
        raise ApiError(400, "validation_failed", "events must belong to this attempt and one epoch")
    f = _fenced(conn, agent, attempt_id, epochs.pop(), token)  # epoch AND token: a re-delivery fences the older holder out
    att, ls = f["attempt"], f["lease"]
    last = conn.execute("select max(seq) m from engine.attempt_events where attempt_id = %s", [attempt_id]).fetchone()
    nxt = 0 if last is None or last["m"] is None else int(last["m"]) + 1
    accepted = 0
    for e in sorted(evs, key=lambda x: int(x["seq"])):
        seq = int(e["seq"])
        if seq < nxt:
            old = conn.execute("select kind, data from engine.attempt_events where attempt_id = %s and seq = %s", [attempt_id, seq]).fetchone()
            if old is None or old["kind"] != e["kind"] or dict(old["data"]) != (e.get("data") or {}):
                raise conflict("version_conflict", "seq already used with different content", seq=seq)
            continue
        if seq != nxt:
            raise conflict("version_conflict", "seq gap", expected_seq=nxt, got=seq)
        if nxt == 0 and e["kind"] != "started":
            raise ApiError(422, "validation_failed", "first event of an attempt must be `started` (the ACK)")
        data = e.get("data") or {}
        if att["stage_kind"] == "plan":
            if e["kind"] not in ("started", "progress", "question", "finished") or planning.unsafe(e):
                raise ApiError(422, "validation_failed", "unsafe planning event")
        if e["kind"] == "proposal":
            planning.initiative(conn, att, data, cid)
        if e["kind"] == "question":
            errors = questions.validate_payload(data)
            if att["stage_kind"] not in ("dev", "plan") or att["state"] != "running":
                errors.append("only a running dev or plan attempt may ask a question")
            if conn.execute("""select 1 from engine.attempt_events where attempt_id = %s
                               and kind in ('question', 'finished') limit 1""", [attempt_id]).fetchone():
                errors.append("an attempt may submit one question before its finished event")
            if errors:
                raise ApiError(422, "validation_failed", "invalid question event", {"reasons": errors})
            data = {k: data[k] for k in questions.PAYLOAD_FIELDS if k in data}
            if "options" in data:
                data["options"] = [{"key": o["key"], "label": o["label"]} for o in data["options"]]
        conn.execute("""insert into engine.attempt_events (attempt_id, seq, epoch, kind, at, raw_ref, failure_class, data)
                        values (%s,%s,%s,%s,%s,%s,%s,%s)""",
                     [attempt_id, seq, ls["epoch"], e["kind"], e["at"], e.get("raw_ref"), e.get("failure_class"), Jsonb(data)])
        if seq == 0 and att["state"] == "leased":  # first accepted `started` = ACK: LEASED -> RUNNING
            conn.execute("update engine.attempts set state = 'running', started_at = engine.now(), progress_at = engine.now() where id = %s",
                         [attempt_id])
            att["state"] = "running"
            if att["stage_kind"] != "plan":
                t = service.lock_task(conn, att["task_id"])
                # review/validation: the task is already REVIEWING/VALIDATING since the lease. A cancel that came before the ACK
                # keeps CANCEL_REQUESTED: the runner learns it from `control` and confirms the stop (review E2)
                if att["stage_kind"] == "dev" and t["state"] == "LEASED":
                    service.transition(conn, t, "RUNNING", f"runner:{agent['id']}", cid)
                service.emit(conn, t["project_id"], attempt_id, 2, "attempt.started", {"task_id": str(t["id"]), "stage_kind": att["stage_kind"]}, cid)
        elif e["kind"] not in ("finished",):
            conn.execute("update engine.attempts set progress_at = engine.now() where id = %s", [attempt_id])
        nxt += 1
        accepted += 1
    _extend(conn, ls["id"])
    cur = must(conn.execute("select stop_reason from engine.attempts where id = %s", [attempt_id]).fetchone())
    return {"accepted": accepted, "control": control(cur)}


def _outcome(conn: Conn, attempt_id: Any, exit_code: int, reported: str | None) -> tuple[str, str | None]:
    """(attempt state, failure_class). Success needs exit 0 AND a provider success result; text alone never counts."""
    evs = conn.execute("select kind, failure_class, data from engine.attempt_events where attempt_id = %s order by seq", [attempt_id]).fetchall()
    success = any(e["kind"] == "progress" and (e["data"] or {}).get("result") == "success" for e in evs)
    errors = [e["failure_class"] for e in evs if e["kind"] == "error" and e["failure_class"]]
    if exit_code == 0 and success and not reported:
        return "succeeded", None
    if reported:
        return "failed", reported
    if errors:
        return "failed", errors[-1]
    if exit_code == 0:
        return "failed", "evidence_missing"   # exit 0 without a valid terminal provider result is never a PASS
    return "failed", "unknown_side_effect"     # S1 cannot inspect workspace/Git side effects of a failed process


def finish(conn: Conn, agent: dict[str, Any], attempt_id: Any, key: str, body: dict[str, Any], cid: str) -> dict[str, Any]:
    touch_agent(conn, agent["id"])
    scope = f"finish:{attempt_id}"
    att0 = conn.execute("select id from engine.attempts where id = %s and agent_id = %s for update", [attempt_id, agent["id"]]).fetchone()
    if att0 is None:
        raise not_found("attempt")
    digest, prev = service.idempotent(conn, scope, key, body)
    if prev:
        return prev[1]
    f = _fenced(conn, agent, attempt_id, body["epoch"], body["fencing_token"])
    att, ls = f["attempt"], f["lease"]
    if att["state"] != "running":
        raise conflict("version_conflict", "attempt was never ACKed (no `started` event)", attempt_state=att["state"])
    exit_code = int(body["exit_code"])
    tree_clear = body.get("tree_clear")
    last = conn.execute("select seq, kind, data from engine.attempt_events where attempt_id = %s order by seq desc limit 1", [attempt_id]).fetchone()
    if last is None or last["kind"] != "finished":  # the process exit is recorded exactly once, as the last event
        conn.execute("""insert into engine.attempt_events (attempt_id, seq, epoch, kind, at, data) values (%s,%s,%s,'finished',now(),%s)""",
                     [attempt_id, 0 if last is None else int(last["seq"]) + 1, ls["epoch"],
                      Jsonb({"exit_code": exit_code, **({"tree_clear": tree_clear} if tree_clear is not None else {})})])
    elif int((last["data"] or {}).get("exit_code", -999)) != exit_code:
        raise conflict("version_conflict", "finish exit_code differs from the recorded finished event")
    if att["stage_kind"] == "plan":
        result = planning.complete(conn, att, body, cid)
        service.remember(conn, scope, key, digest, 200, result)
        return result
    stop = att["stop_reason"]
    question = None
    fclass: str | None
    if stop == "cancel":
        state, fclass = "canceled", "canceled"
    elif stop:  # no_progress / deadline_exceeded: stopped by the Engine, never a success
        state, fclass = "failed", stop
    elif body.get("outcome") == "needs_input":
        state, fclass = "failed", "evidence_missing"
        if exit_code == 0 and att["stage_kind"] == "dev" and tree_clear is not False:
            t = service.lock_task(conn, att["task_id"])
            rows = conn.execute("""select data from engine.attempt_events where attempt_id = %s and kind = 'question'
                                   order by seq limit 2""", [attempt_id]).fetchall()
            if t["state"] == "RUNNING" and len(rows) == 1 and not questions.validate_payload(rows[0]["data"]):
                question = rows[0]["data"]
                state, fclass = "needs_input", None
    else:
        state, fclass = _outcome(conn, attempt_id, exit_code, body.get("failure_class"))
    verdict = body.get("verdict") if att["stage_kind"] in ("review", "validation") else None
    if state == "succeeded" and att["stage_kind"] in ("review", "validation") and verdict not in pipeline.EXPECTED[att["stage_kind"]]:
        state, fclass = "failed", "evidence_missing"  # a stage without its structured verdict never passes
    t0 = must(conn.execute("select * from engine.tasks where id = %s", [att["task_id"]]).fetchone())
    if state == "succeeded" and att["stage_kind"] in ("review", "validation") and not gitflow.stage_checked_candidate(conn, t0, att, body):
        state, fclass = "failed", "evidence_missing"  # ADR-0013 §1: a verdict counts only for the exact, untouched candidate
    gitlab_review = att["stage_kind"] == "review" and gitflow.is_gitlab(conn, t0["project_id"])
    if state == "succeeded" and gitlab_review and gitlab_flow.review_schema_errors(body):
        state, fclass = "failed", "evidence_missing"   # ADR-0018 §5: a review without the SPEC §6.2 schema never counts
        service.audit(conn, f"runner:{agent['id']}", "review.schema_rejected", f"attempt:{attempt_id}",
                      ",".join(gitlab_flow.review_schema_errors(body))[:300], cid)
    if state == "succeeded" and att["stage_kind"] == "dev" and t0["state"] == "RUNNING" and gitflow.bound(conn, t0["project_id"]):
        git_fail = gitflow.dev_result(conn, t0, att, body, f"runner:{agent['id']}", cid)
        if git_fail:
            state, fclass = "failed", git_fail
    conn.execute("""update engine.attempts set state = %s, exit_code = %s, failure_class = %s, finished_at = engine.now(), tree_clear = %s,
                    verdict = %s, findings = %s, evidence_refs = %s where id = %s""",
                 [state, exit_code, fclass, tree_clear, verdict if state == "succeeded" else None,
                  Jsonb(body.get("findings") or []) if verdict else None,
                  Jsonb(body["evidence_refs"]) if isinstance(body.get("evidence_refs"), list) else None, attempt_id])
    if state == "succeeded" and gitlab_review and verdict:
        gitlab_flow.enqueue_review_note(conn, t0, att, agent, verdict, list(body.get("findings") or []), list(body.get("evidence_refs") or []))
    conn.execute("update engine.leases set released_at = clock_timestamp() where id = %s", [ls["id"]])
    t = service.lock_task(conn, att["task_id"])
    actor = f"runner:{agent['id']}"
    if tree_clear is False:  # something of the provider tree may still run: a human must look, the identity gets no work
        fleet.set_agent_state(conn, agent["id"], "quarantined", actor, f"attempt {attempt_id}: process tree not clear", cid)
        fleet.raise_attention(conn, f"attempt:{attempt_id}:tree_not_clear", "critical", "provider processes survived the stop",
                              project_id=t["project_id"], agent_id=agent["id"], task_id=t["id"], attempt_id=attempt_id)
        if t["state"] in ("RUNNING", "CANCEL_REQUESTED", "REVIEWING", "VALIDATING"):  # never stuck without an attempt (review E3)
            service.transition(conn, t, "NEEDS_ATTENTION", actor, cid, "process tree not clear")
    elif t["state"] == "CANCEL_REQUESTED":
        service.transition(conn, t, "CANCELED", actor, cid, "runner confirmed the process tree stopped")
    elif t["state"] in ("REVIEWING", "VALIDATING"):
        pipeline.stage_finished(conn, t, att, state, fclass, verdict, actor, cid)
    elif t["state"] == "RUNNING":
        if question is not None:
            questions.ask(conn, t, att, agent, question, cid)
        elif state == "succeeded":  # waits for an independent reviewer (never DONE here)
            service.transition(conn, t, "REVIEW_QUEUED", actor, cid)
        elif fclass in ("git_conflict", "git_rejected", "no_changes"):  # not safely retryable: a human decides (SPEC §5.2)
            gitflow.attention_for(conn, t, att, fclass)
            service.transition(conn, t, "NEEDS_ATTENTION", actor, cid, fclass)
        elif stop == "deadline_exceeded":
            service.transition(conn, t, "NEEDS_ATTENTION", actor, cid, fclass)
        else:
            fleet.after_failure(conn, t, {**att, "failure_class": fclass}, fclass, actor, cid)
    service.emit(conn, t["project_id"], attempt_id, 3, "attempt.finished", {"task_id": str(t["id"]), "state": state, "exit_code": exit_code,
                                                                             "failure_class": fclass}, cid)
    resp = {"attempt_id": str(attempt_id), "attempt_state": state, "failure_class": fclass}
    service.remember(conn, scope, key, digest, 200, resp)
    return resp


def recovery_report(conn: Conn, agent: dict[str, Any], attempt_id: Any, key: str, body: dict[str, Any], cid: str) -> dict[str, Any]:
    """Old worker confirms (or not) that the provider tree of a lost lease is stopped (ADR-0011 §6). Fenced by the LAST
    lease of the attempt (epoch + token), which may already be reclaimed. Only now may the task be re-dispatched."""
    att = conn.execute("select * from engine.attempts where id = %s for update", [attempt_id]).fetchone()
    if not att or att["agent_id"] != agent["id"]:
        raise not_found("attempt")
    scope = f"recovery:{attempt_id}"
    digest, prev = service.idempotent(conn, scope, key, body)
    if prev:
        return prev[1]
    ls = must(conn.execute("select * from engine.leases where attempt_id = %s", [attempt_id]).fetchone())
    if int(body["epoch"]) != int(ls["epoch"]) or claim.token_hash(body["fencing_token"]) != ls["fencing_token_hash"]:
        raise conflict("version_conflict", "stale epoch or fencing token", current_epoch=int(ls["epoch"]))
    if ls["released_at"] is None:
        raise conflict("lease_active", "the lease has not been reclaimed yet; keep reporting")
    if att["state"] != "recovery_pending" or att["recovery_reported_at"] is not None:
        raise conflict("version_conflict", "attempt is not waiting for a recovery report", attempt_state=att["state"])
    clear = bool(body["stopped"]) and bool(body["tree_clear"])
    actor = f"runner:{agent['id']}"
    if att["stage_kind"] == "plan":
        conn.execute("update engine.attempts set recovery_reported_at=engine.now() where id=%s", [attempt_id])
        fleet.resolve_key(conn, f"planning-recovery:{attempt_id}", actor, "recovery reported")
        result = planning.complete(conn, att, {"exit_code": 1, "tree_clear": clear}, cid)
        result["tree_clear"] = clear
        service.remember(conn, scope, key, digest, 200, result)
        return result
    t = service.lock_task(conn, att["task_id"])
    canceled = att["stop_reason"] == "cancel"
    new_state = "canceled" if canceled and clear else ("failed" if clear else "recovery_pending")
    conn.execute("""update engine.attempts set recovery_reported_at = engine.now(), tree_clear = %s, state = %s,
                    failure_class = case when %s then 'canceled' else failure_class end,
                    finished_at = coalesce(finished_at, engine.now()) where id = %s""", [clear, new_state, canceled and clear, attempt_id])
    service.emit(conn, t["project_id"], attempt_id, 4, "attempt.recovery_reported", {"task_id": str(t["id"]), "tree_clear": clear}, cid)
    if not clear:
        fleet.set_agent_state(conn, agent["id"], "quarantined", actor, f"attempt {attempt_id}: stop not confirmed", cid)
        fleet.raise_attention(conn, f"attempt:{attempt_id}:tree_not_clear", "critical", "worker could not confirm its processes stopped",
                              project_id=t["project_id"], agent_id=agent["id"], task_id=t["id"], attempt_id=attempt_id)
        if t["state"] == "RECOVERY_PENDING":
            service.transition(conn, t, "NEEDS_ATTENTION", actor, cid, "stop not confirmed")
    elif t["state"] == "RECOVERY_PENDING":  # safe recovery confirmed (fake profile: no workspace/Git side effects)
        if att["stage_kind"] in ("review", "validation"):  # back to the same stage, not to dev (ADR-0015 §9)
            fleet.after_stage_failure(conn, t, {**att, "failure_class": "lease_lost"}, "lease_lost", actor, cid)
        else:
            fleet.after_failure(conn, t, {**att, "failure_class": "lease_lost"}, "lease_lost", actor, cid)

    # a canceled-but-lost attempt (task NEEDS_ATTENTION, agent quarantined) stays with a human: nothing else changes
    resp = {"attempt_id": str(attempt_id), "attempt_state": new_state, "tree_clear": clear}
    service.remember(conn, scope, key, digest, 200, resp)
    service.audit(conn, actor, "attempt.recovery_report", f"attempt:{attempt_id}", new_state, cid)
    return resp


def expire_leases(conn: Conn, cid: str | None = None) -> int:
    """Lease sweeper: un-ACKed or silent leases past expiry -> attempt recovery_pending (SPEC §5.1). The old worker may
    still run, so nothing is re-dispatched until it confirms the stop (recovery_report). A lost CANCEL is not a cancel:
    the task goes to a human and the identity is quarantined (ADR-0011 §6)."""
    rows = conn.execute("""select l.id lease_id, l.agent_id, l.attempt_id, a.task_id from engine.leases l join engine.attempts a on a.id = l.attempt_id
                           where l.released_at is null and l.expires_at < engine.now() for update of l skip locked""").fetchall()
    for r in rows:
        conn.execute("update engine.leases set released_at = clock_timestamp() where id = %s", [r["lease_id"]])
        conn.execute("update engine.attempts set state = 'recovery_pending', failure_class = 'lease_lost' where id = %s", [r["attempt_id"]])
        if r["task_id"] is None:
            fleet.raise_attention(conn, f"planning-recovery:{r['attempt_id']}", "warning",
                                  "Planning lease expired, waiting for recovery report",
                                  agent_id=r["agent_id"], attempt_id=r["attempt_id"])
            service.audit(conn, "engine:lease-sweeper", "planning.lease_lost", f"attempt:{r['attempt_id']}", "recovery_pending", cid)
            continue
        t = service.lock_task(conn, r["task_id"])
        if t["state"] in ("LEASED", "RUNNING", "REVIEWING", "VALIDATING"):
            service.transition(conn, t, "RECOVERY_PENDING", "engine:lease-sweeper", cid, "lease_lost")
        elif t["state"] == "CANCEL_REQUESTED":
            service.transition(conn, t, "NEEDS_ATTENTION", "engine:lease-sweeper", cid, "cancel_unconfirmed")
            fleet.set_agent_state(conn, r["agent_id"], "quarantined", "engine:lease-sweeper", f"attempt {r['attempt_id']}: cancel not confirmed", cid)
            fleet.raise_attention(conn, f"attempt:{r['attempt_id']}:cancel_unconfirmed", "critical",
                                  "cancel requested but the worker never confirmed it stopped; it may still be running",
                                  project_id=t["project_id"], agent_id=r["agent_id"], task_id=t["id"], attempt_id=r["attempt_id"])
    return len(rows)


def watchdog(conn: Conn, cid: str | None = None) -> int:
    """Running attempts past their total deadline or without progress for inactivity_s get a stop request (delivered
    as `control`). A heartbeat is not progress (SPEC §5.1); the agent stays online: stuck is not offline."""
    rows = conn.execute("""update engine.attempts a set stop_reason = case
                             when a.started_at < engine.now() - make_interval(secs => t.total_s) then 'deadline_exceeded' else 'no_progress' end
                           from engine.tasks t
                           where t.id = a.task_id and a.state = 'running' and a.stop_reason is null
                             and (a.started_at < engine.now() - make_interval(secs => t.total_s)
                                  or a.progress_at < engine.now() - make_interval(secs => t.inactivity_s))
                           returning a.id, a.stop_reason""").fetchall()
    rows.extend(conn.execute("""update engine.attempts set stop_reason=case when started_at < engine.now()-interval '5400 seconds'
                                then 'deadline_exceeded' else 'no_progress' end
                                where stage_kind='plan' and state='running' and stop_reason is null
                                and (started_at < engine.now()-interval '5400 seconds' or progress_at < engine.now()-interval '600 seconds')
                                returning id,stop_reason""").fetchall())
    for r in rows:
        service.audit(conn, "engine:watchdog", "attempt.stop_requested", f"attempt:{r['id']}", r["stop_reason"], cid)
    return len(rows)
