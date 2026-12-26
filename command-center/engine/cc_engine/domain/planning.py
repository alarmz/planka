"""ADR-0022. A proposal is never a dispatchable task."""
from __future__ import annotations

import json
from typing import Any

from psycopg.types.json import Jsonb

from cc_engine.config import Settings
from cc_engine.db.conn import Conn, must
from cc_engine.domain import access, attachments, board_factory, ci_log, dag, fleet, questions, repos, service, specs, users
from cc_engine.domain.errors import ApiError, conflict, not_found

Row = dict[str, Any]


def unsafe(value: Any) -> bool:
    text = json.dumps(value, ensure_ascii=False)
    return "\\u0000" in text or attachments.secret_scan(text.encode()) or any(pattern.search(text) for pattern in ci_log._SECRETS)


def problem(doc: Any) -> str | None:
    if unsafe(doc):
        return "secret_detected"
    if not isinstance(doc, dict) or set(doc) != {"name", "content_markdown", "proposal"}:
        return "invalid_document"
    for key, limit in (("name", 128), ("content_markdown", 200000)):
        if not isinstance(doc[key], str) or not doc[key].strip() or len(doc[key]) > limit:
            return "invalid_document"
    p = doc["proposal"]
    if specs.proposal_shape_errors(p) or not p["tasks"]:
        return "invalid_proposal"
    if any(t.get("parent") == "" for t in p["tasks"]):
        return "unknown_key"
    errors = specs.proposal_semantic_errors(p)
    if errors:
        return errors[0]["reason"]
    if dag.find_cycle([(t["key"], d) for t in p["tasks"] for d in t["depends_on"] + ([t["parent"]] if "parent" in t else [])]):
        return "cycle"
    return None


def check_text(text: str) -> None:
    if not text.strip() or len(text) > 20000:
        raise ApiError(400, "validation_failed", "expected 1-20000 characters")
    if unsafe(text):
        raise ApiError(422, "secret_detected", "cannot send sensitive material")


def creator(conn: Conn, user: Row) -> bool:
    return users.has_role(conn, user, "project_creator") or conn.execute(
        "select 1 from engine.project_grants where user_id=%s and role='owner' limit 1", [user["id"]]).fetchone() is not None


def active_user(conn: Conn, uid: Any) -> Row:
    u = conn.execute("select id,username from engine.users where id=%s and not disabled", [uid]).fetchone()
    if not u:
        raise not_found("active user")
    return u


def details(conn: Conn, user: Row, ids: list[Any]) -> list[Row]:
    if len(ids) > 10:
        raise ApiError(400, "validation_failed", "too many attachments")
    result = []
    for aid in ids:
        a, data = attachments.read(conn, user, aid)
        access.require(conn, user, a["project_id"], "operator")
        if a["sensitivity"] == "secret" or attachments.secret_scan(data):
            raise ApiError(422, "secret_detected", "sensitive attachment")
        if a["content_type"] not in attachments.TEXT_TYPES:
            raise ApiError(415, "unsupported_type", "planning accepts text and Markdown")
        result.append({"filename": a["filename"], "text": data.decode()})
    if unsafe(result):
        raise ApiError(422, "secret_detected", "sensitive attachment")
    return result


def check_target(conn: Conn, user: Row, target: Any) -> None:
    if not users.has_role(conn, user, "repo_admin"):
        raise ApiError(403, "forbidden", "repo_admin required to select a target")
    if not repos.check_ok(conn.execute("select last_check from engine.repo_targets where id=%s", [target]).fetchone()):
        raise conflict("target_not_checked", "check the repository first")


def submit(conn: Conn, user: Row, body: Row, cid: str) -> Any:
    if not creator(conn, user):
        raise ApiError(403, "forbidden", "project_creator or project owner required")
    check_text(body["idea"])
    if "owner_username" in body:
        # ADR-0022 §5.3: the proposer names the owner. Someone without the user directory does so by the exact account
        # name; a name that is unknown and one that is disabled get the same answer.
        owner = conn.execute("select id,username from engine.users where username=%s and not disabled", [body["owner_username"]]).fetchone()
        if not owner:
            raise ApiError(400, "validation_failed", "no active account has this name", {"field": "owner_username"})
    else:
        owner = active_user(conn, body.get("owner_id", user["id"]))
    ids = body.get("attachment_ids", [])
    if ids and not body.get("send_attachments"):
        raise conflict("consent_required", "preview and confirm attachments before sending")
    details(conn, user, ids)
    target = body.get("repo_target_id")
    if target:
        check_target(conn, user, target)
    pid = must(conn.execute("""insert into engine.project_proposals(proposer_id,owner_id,idea,attachment_ids,repo_target_id)
                               values (%s,%s,%s,%s,%s) returning id""", [user["id"], owner["id"], body["idea"], ids, target]).fetchone())["id"]
    service.audit(conn, f"user:{user['username']}", "proposal.submit", f"proposal:{pid}", "ok", cid)
    return pid


def request_spec_draft(conn: Conn, *, project_id: Any, user: dict[str, Any], note: str, cid: str) -> Any:
    return draft(conn, project_id, user, note, cid)


def draft(conn: Conn, project_id: Any, user: Row, note: str, cid: str, spec_id: Any = None) -> Any:
    access.require(conn, user, project_id, "operator")
    check_text(note)
    if spec_id:
        if str(specs.spec_for(conn, user, spec_id, "operator")["project_id"]) != str(project_id):
            raise not_found("spec")
    else:
        latest = conn.execute("select id from engine.specs where project_id=%s order by created_at desc,id limit 1", [project_id]).fetchone()
        spec_id = latest["id"] if latest else None
    pid = must(conn.execute("""insert into engine.project_proposals(project_id,spec_id,proposer_id,owner_id,idea)
                               values (%s,%s,%s,%s,%s) returning id""", [project_id, spec_id, user["id"], user["id"], note]).fetchone())["id"]
    service.audit(conn, f"user:{user['username']}", "spec.request_draft", f"proposal:{pid}", "ok", cid)
    return pid


def initiative(conn: Conn, att: Row, data: Row, cid: str) -> None:
    if att["state"] != "running" or not att["task_id"] or set(data) != {"idea"} or not isinstance(data["idea"], str):
        raise ApiError(422, "validation_failed", "only a running task can suggest an idea")
    check_text(data["idea"])
    aid = att["agent_id"]
    conn.execute("select id from engine.agents where id=%s for update", [aid])
    if conn.execute("""select 1 from engine.project_proposals where origin_agent_id=%s
                       and status not in ('created','failed','rejected') offset 1 limit 1""", [aid]).fetchone():
        raise conflict("proposal_limit", "two proposals already pending")
    owner = conn.execute("""select g.user_id from engine.tasks t join engine.project_grants g on g.project_id=t.project_id
                            join engine.users u on u.id=g.user_id where t.id=%s and g.role='owner' and not u.disabled
                            order by g.user_id limit 1""", [att["task_id"]]).fetchone()
    if not owner:
        raise conflict("owner_required", "a project owner must receive the suggestion")
    pid = must(conn.execute("""insert into engine.project_proposals(status,origin_agent_id,owner_id,idea)
                               values ('pending',%s,%s,%s) returning id""", [aid, owner["user_id"], data["idea"]]).fetchone())["id"]
    service.audit(conn, f"runner:{aid}", "proposal.suggest", f"proposal:{pid}", "ok", cid)


def get(conn: Conn, pid: Any, lock: bool = False) -> Row:
    sql = "select * from engine.project_proposals where id=%s"
    p = conn.execute(sql + " for update" if lock else sql, [pid]).fetchone()
    if not p:
        raise not_found("proposal")
    return p


def view(p: Row) -> Row:
    return {k: str(v) if k.endswith("_id") and v is not None else v for k, v in p.items() if k not in ("id", "created_at", "attachment_ids")} | {
        "id": str(p["id"]), "created_at": service.iso(p["created_at"]), "attachment_ids": [str(x) for x in p["attachment_ids"]]}


def visible(conn: Conn, user: Row, pid: Any = None) -> list[Row]:
    rows = conn.execute("""select p.* from engine.project_proposals p where (%s::uuid is null or p.id=%s)
                           and (p.proposer_id=%s or p.owner_id=%s or %s)
                           and (p.project_id is null or p.status='created' or exists
                             (select 1 from engine.project_grants g where g.project_id=p.project_id and g.user_id=%s))
                           order by p.created_at desc""", [pid, pid, user["id"], user["id"], users.has_role(conn, user, "project_creator"), user["id"]])
    return [view(p) for p in rows]


def save(conn: Conn, p: Row, user: Row, project: Any, doc: Row, agent: Any, cid: str) -> None:
    sid = p["spec_id"] or specs.create_spec(conn, user, project, doc["name"], cid)["id"]
    rev = specs.create_revision(conn, user, sid, doc, cid, author_agent_id=agent)
    conn.execute("""update engine.project_proposals set project_id=%s,spec_id=%s,revision_id=%s,status=%s,
                    version=version+1, author_agent_id=%s,reason=null where id=%s""",
                 [project, sid, rev["id"], "drafted" if p["project_id"] else "created", agent, p["id"]])


def decide(conn: Conn, cfg: Settings, user: Row, pid: Any, action: str, body: Row, cid: str) -> Row:
    # Serialize human decisions without holding the proposal row during Planka I/O.
    conn.execute("select pg_advisory_xact_lock(hashtextextended(%s,0))", [f"decision:{pid}"])
    if not visible(conn, user, pid):
        raise not_found("proposal")
    if action == "reject":
        # Same lock order as finish/recovery (attempt before proposal).
        conn.execute("select id from engine.attempts where proposal_id=%s and state in ('leased','running') for update", [pid])
    p = get(conn, pid, action != "create")
    uid = user["id"]
    actor = f"user:{user['username']}"
    owner = uid == p["owner_id"]
    if action == "answer" and p["project_id"]:
        role = access.require(conn, user, p["project_id"], "operator")
        owner = role == "owner"
    can_answer = action == "answer" and uid == p["proposer_id"] and not (p["question"] or {}).get("requires_owner")
    can_accept = action == "accept" and users.has_role(conn, user, "project_creator")
    can_reject = action == "reject" and (uid == p["proposer_id"] or users.has_role(conn, user, "project_creator"))
    if not (owner or can_answer or can_accept or can_reject):
        raise ApiError(403, "forbidden", "designated owner required")
    if action == "create" and p["status"] == "created":
        return view(p)
    expected = {"create": "awaiting_owner", "return": "awaiting_owner", "accept": "pending", "answer": "needs_input"}
    allowed = ("pending", "planning", "awaiting_owner", "needs_input", "failed") if action == "reject" else (expected[action],)
    if p["version"] != body["expected_version"] or p["status"] not in allowed:
        raise conflict("version_conflict", "proposal changed", current_version=p["version"])
    if action == "reject":
        conn.execute("update engine.project_proposals set status='rejected',version=version+1 where id=%s", [pid])
        conn.execute("update engine.attempts set stop_reason='cancel' where proposal_id=%s and state in ('leased','running')", [pid])
        fleet.resolve_key(conn, f"planning:{pid}", actor, "proposal rejected")
    elif action == "accept":
        if not creator(conn, user):
            raise ApiError(403, "forbidden", "creator required")
        conn.execute("update engine.project_proposals set proposer_id=%s,status='planning',version=version+1 where id=%s", [uid, pid])
    elif action == "return":
        check_text(body["feedback"])
        conn.execute("""update engine.project_proposals set feedback=%s,status='planning',failures=0,version=version+1
                        where id=%s""", [body["feedback"], pid])
    elif action == "answer":
        answer = {"selected": body.get("selected", []), "text": body.get("text")}
        if questions.validate_answer(p["question"], answer["selected"], answer["text"]) or unsafe(answer):
            raise ApiError(422, "validation_failed", "invalid or sensitive answer")
        conn.execute("""update engine.project_proposals set answers=answers || %s,question=null,status='planning',version=version+1
                        where id=%s""", [Jsonb([{"question": p["question"], **answer}]), pid])
    else:
        proposer = active_user(conn, p["proposer_id"])
        if p["repo_target_id"]:
            check_target(conn, proposer, p["repo_target_id"])
        project = board_factory.create_project(conn, cfg, name=p["document"]["name"], key=f"proposal:{pid}", owner_id=uid,
                                               operator_id=p["proposer_id"], actor=actor, cid=cid)
        if p["repo_target_id"]:
            repos.bind(conn, project, "gitlab", p["repo_target_id"], actor, cid, require_check=True)
        save(conn, p, user, project, p["document"], p["author_agent_id"], cid)
    service.audit(conn, actor, f"proposal.{action}", f"proposal:{pid}", "ok", cid)
    return view(get(conn, pid))


def instructions(conn: Conn, p: Row) -> Row:
    try:
        user = active_user(conn, p["proposer_id"])
    except ApiError as exc:
        raise ApiError(404, "proposer_unavailable", "inactive proposer") from exc
    if p["project_id"]:
        try:
            access.require(conn, user, p["project_id"], "operator")
        except ApiError as exc:
            raise ApiError(exc.status, "project_access_denied", "project access lost") from exc
    try:
        files = details(conn, user, p["attachment_ids"])
    except ApiError as exc:
        if exc.status in (403, 404):
            raise ApiError(exc.status, "attachment_unavailable", "attachment access lost") from exc
        raise
    spec = None
    messages = []
    if p["spec_id"]:
        spec = conn.execute("""select revision,content_markdown,proposal from engine.spec_revisions where spec_id=%s
                               order by revision desc limit 1""", [p["spec_id"]]).fetchone()
        messages = [m["body_markdown"] for m in conn.execute("""select body_markdown from engine.spec_messages
                    where spec_id=%s and author_kind='user' order by seq""", [p["spec_id"]])]
    result = {"stage_kind": "plan", "idea": p["idea"], "feedback": p["feedback"], "previous": p["document"], "reason": p["reason"],
              "messages": messages, "spec": spec, "answers": p["answers"], "attachments": files}
    if unsafe(result):
        raise ApiError(422, "secret_detected", "sensitive instructions blocked")
    return result


def complete(conn: Conn, att: Row, body: Row, cid: str) -> Row:
    p = get(conn, att["proposal_id"], True)
    docs = body.get("findings", [])
    doc = docs[0] if len(docs) == 1 else {}
    reason = att["stop_reason"] or ("provider_failed" if body["exit_code"] else None)
    if body.get("failure_class"):
        allowed = ("secret_detected", "permission_denied", "workspace_error", "invalid_document")
        reason = reason if att["stop_reason"] else (body["failure_class"] if body["failure_class"] in allowed else "provider_failed")
    if body.get("tree_clear") is False:
        reason = "tree_not_clear"
        fleet.set_agent_state(conn, att["agent_id"], "quarantined", f"runner:{att['agent_id']}", reason, cid)
    if body.get("head_sha") or "bundle_b64" in body or body.get("candidate_sha"):
        reason = "permission_denied"
    if p.get("status") == "rejected":
        return finish_attempt(conn, att, body, reason or "cancel", cid)
    q = conn.execute("select data from engine.attempt_events where attempt_id=%s and kind='question'", [att["id"]]).fetchone()
    recipient = p["owner_id"] if q else None
    if q and p["project_id"] and q["data"].get("requires_owner"):
        owner = conn.execute("""select g.user_id from engine.project_grants g join engine.users u on u.id=g.user_id
                                where g.project_id=%s and g.role='owner' and not u.disabled order by g.user_id limit 1""",
                             [p["project_id"]]).fetchone()
        if owner:
            recipient = owner["user_id"]
        else:
            reason = "owner_required"
    if q and body.get("outcome") == "needs_input" and not reason and len(p["answers"]) < questions.MAX_PER_TASK:
        conn.execute("""update engine.project_proposals set question=%s,owner_id=%s,status='needs_input',version=version+1 where id=%s""",
                     [Jsonb(q["data"]), recipient, p["id"]])
    else:
        reason = reason or problem(doc)
        if not reason and p["project_id"]:
            try:
                with conn.transaction():
                    save(conn, p, active_user(conn, p["proposer_id"]), p["project_id"], doc, att["agent_id"], cid)
            except ApiError:
                reason = "draft_refused"
        elif not reason:
            conn.execute("""update engine.project_proposals set document=%s,author_agent_id=%s,status='awaiting_owner',
                            reason=null,version=version+1 where id=%s""", [Jsonb(doc), att["agent_id"], p["id"]])
        if reason:
            record_failure(conn, p, att, reason, terminal=p["failures"] >= 2 or reason == "tree_not_clear")
    return finish_attempt(conn, att, body, reason, cid)


def record_failure(conn: Conn, p: Row, att: Row, reason: str, *, terminal: bool) -> None:
    conn.execute("""update engine.project_proposals set failures=failures+1,reason=%s,status=%s,version=version+1 where id=%s""",
                 [reason, "failed" if terminal else "planning", p["id"]])
    if terminal:
        fleet.raise_attention(conn, f"planning:{p['id']}", "warning", f"Planning failed: {reason}",
                              project_id=p["project_id"], agent_id=att["agent_id"] if p["project_id"] else None, attempt_id=att["id"])


def finish_attempt(conn: Conn, att: Row, body: Row, reason: str | None, cid: str) -> Row:
    state = "failed" if reason else "succeeded"
    conn.execute("""update engine.attempts set state=%s,exit_code=%s,failure_class=%s,tree_clear=%s,finished_at=engine.now() where id=%s""",
                 [state, body["exit_code"], reason, body.get("tree_clear"), att["id"]])
    conn.execute("update engine.leases set released_at=clock_timestamp() where attempt_id=%s and released_at is null", [att["id"]])
    service.audit(conn, f"runner:{att['agent_id']}", "planning.finish", f"proposal:{att['proposal_id']}", reason or "ok", cid)
    return {"attempt_id": str(att["id"]), "attempt_state": state, "failure_class": reason}
