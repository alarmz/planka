"""Specification Studio (SPEC §3.4, ADR-0012 §2, §3): specs, immutable revisions, digest-bound approval, the discussion
session with the fake-profile fixture agent, and the atomic, replayable materialization of a proposal into a task DAG."""
from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

from psycopg.types.json import Jsonb

from cc_engine.db.conn import Conn, must
from cc_engine.domain import access, dag, service
from cc_engine.domain.canonical import sha256_hex
from cc_engine.domain.errors import ApiError, conflict, not_found

SPEC_POLICY = "s3-spec-v1"
ALLOWED_CAPABILITIES = frozenset({"dev"})
MAX_TASKS = 50
_KEY = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
_TASK_FIELDS = {"key": str, "title": str, "capability": str, "priority": int, "requirement_ids": list, "depends_on": list}
FIXTURE = Path(os.environ.get("CC_SPEC_FIXTURE", Path(__file__).resolve().parents[3] / "tests/fixtures/spec_conversation/default.json"))


# ------------------------------------------------------------------ pure rules
def content_digest(markdown: str, attachment_shas: list[str], proposal: dict[str, Any]) -> str:
    return sha256_hex({"content_markdown": markdown, "attachments": sorted(attachment_shas), "proposal": proposal})


def proposal_digest(proposal: dict[str, Any]) -> str:
    return sha256_hex(proposal)


def proposal_shape_errors(p: Any) -> list[str]:
    """Structure only (400 at save time). Semantics (cycles, keys, capabilities) are checked at materialize."""
    if not isinstance(p, dict) or set(p) != {"tasks"} or not isinstance(p["tasks"], list):
        return ["proposal must be {\"tasks\": [...]}"]
    errs: list[str] = []
    for i, t in enumerate(p["tasks"]):
        if not isinstance(t, dict):
            errs.append(f"tasks[{i}] must be an object")
            continue
        extra = set(t) - set(_TASK_FIELDS) - {"parent"}
        missing = set(_TASK_FIELDS) - set(t)
        if extra or missing:
            errs.append(f"tasks[{i}] fields: missing {sorted(missing)} extra {sorted(extra)}")
            continue
        for k, typ in _TASK_FIELDS.items():
            if not isinstance(t[k], typ) or isinstance(t[k], bool):
                errs.append(f"tasks[{i}].{k} has the wrong type")
        if isinstance(t["key"], str) and not _KEY.match(t["key"]):
            errs.append(f"tasks[{i}].key is invalid")
        if isinstance(t["title"], str) and not 1 <= len(t["title"]) <= 300:
            errs.append(f"tasks[{i}].title length")
        if isinstance(t["priority"], int) and not 0 <= t["priority"] <= 4:
            errs.append(f"tasks[{i}].priority out of range")
        for k in ("requirement_ids", "depends_on"):
            if isinstance(t[k], list) and not all(isinstance(x, str) for x in t[k]):
                errs.append(f"tasks[{i}].{k} must be strings")
        if "parent" in t and not isinstance(t["parent"], str):
            errs.append(f"tasks[{i}].parent must be a key")
    return errs


def proposal_semantic_errors(p: dict[str, Any], allowed_capabilities: frozenset[str] | set[str] = ALLOWED_CAPABILITIES) -> list[dict[str, str]]:
    tasks = p["tasks"]
    errs: list[dict[str, str]] = []
    if len(tasks) > MAX_TASKS:
        errs.append({"key": "*", "reason": "too_many"})
    keys = [t["key"] for t in tasks]
    for k in sorted({k for k in keys if keys.count(k) > 1}):
        errs.append({"key": k, "reason": "duplicate_key"})
    known = set(keys)
    for t in tasks:
        if t["capability"] not in allowed_capabilities:
            errs.append({"key": t["key"], "reason": "capability"})
        for d in t["depends_on"] + ([t["parent"]] if t.get("parent") else []):
            if d == t["key"]:
                errs.append({"key": t["key"], "reason": "self_dependency"})
            elif d not in known:
                errs.append({"key": t["key"], "reason": "unknown_key"})
    if not errs:
        cyc = dag.find_cycle([(t["key"], d) for t in tasks for d in t["depends_on"]])
        if cyc:
            errs.append({"key": "→".join(cyc), "reason": "cycle"})
    return errs


# ------------------------------------------------------------------ JSON
def spec_json(s: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(s["id"]), "project_id": str(s["project_id"]), "title": s["title"], "created_at": service.iso(s["created_at"])}


def revision_json(r: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(r["id"]), "spec_id": str(r["spec_id"]), "project_id": str(r["project_id"]), "revision": r["revision"],
            "author_kind": r.get("author_kind", "user"), "author_agent_id": str(r["author_agent_id"]) if r.get("author_agent_id") else None,
            "content_markdown": r["content_markdown"], "attachment_ids": [str(x) for x in r["attachment_ids"]], "proposal": r["proposal"],
            "proposal_digest": r["proposal_digest"], "content_digest": r["content_digest"], "status": r["status"],
            "approval_id": str(r["approval_id"]) if r["approval_id"] else None, "version": r["version"],
            "created_at": service.iso(r["created_at"])}


def message_json(m: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(m["id"]), "seq": m["seq"], "author_kind": m["author_kind"], "author": m["author"], "body_markdown": m["body_markdown"],
            "attachment_ids": [str(x) for x in m["attachment_ids"]], "proposal": m["proposal"], "created_at": service.iso(m["created_at"])}


# ------------------------------------------------------------------ lookups with ACL
def spec_for(conn: Conn, user: dict[str, Any], spec_id: Any, need: str = "viewer", lock: bool = False) -> dict[str, Any]:
    q = "select * from engine.specs where id = %s for update" if lock else "select * from engine.specs where id = %s"
    s = conn.execute(q, [spec_id]).fetchone()
    if not s:
        raise not_found("spec")
    access.require(conn, user, s["project_id"], need, "spec")
    return s


def revision_for(conn: Conn, user: dict[str, Any], rev_id: Any, need: str = "viewer") -> dict[str, Any]:
    r = conn.execute("select * from engine.spec_revisions where id = %s", [rev_id]).fetchone()
    if not r:
        raise not_found("spec revision")
    access.require(conn, user, r["project_id"], need, "spec revision")
    return r


def _attachment_shas(conn: Conn, project_id: Any, ids: list[str], allow_secret: bool) -> list[str]:
    if not ids:
        return []
    rows = conn.execute("select id, sha256, sensitivity from engine.attachments where project_id = %s and id = any(%s::uuid[])",
                        [project_id, ids]).fetchall()
    if len(rows) != len(set(ids)):
        raise not_found("attachment")
    if not allow_secret and any(r["sensitivity"] == "secret" for r in rows):
        raise ApiError(422, "secret_detected", "an attachment contains secret material and cannot be sent to the model")
    return [r["sha256"] for r in rows]


# ------------------------------------------------------------------ commands
def create_spec(conn: Conn, user: dict[str, Any], project_id: Any, title: str, cid: str) -> dict[str, Any]:
    access.require(conn, user, project_id, "operator")
    s = must(conn.execute("insert into engine.specs (project_id, title, created_by) values (%s,%s,%s) returning *",
                          [project_id, title, user["id"]]).fetchone())
    service.emit(conn, project_id, s["id"], 1, "spec.created", {"title": title}, cid)
    service.audit(conn, f"user:{user['username']}", "spec.create", f"spec:{s['id']}", "ok", cid)
    return spec_json(s)


def create_revision(conn: Conn, user: dict[str, Any], spec_id: Any, body: dict[str, Any], cid: str, *,
                    author_agent_id: Any = None) -> dict[str, Any]:
    s = spec_for(conn, user, spec_id, "operator", lock=True)
    proposal = body.get("proposal") or {"tasks": []}
    errs = proposal_shape_errors(proposal)
    if errs:
        raise ApiError(400, "validation_failed", "proposal is malformed", {"errors": errs[:20]})
    ids = [str(x) for x in body.get("attachment_ids", [])]
    shas = _attachment_shas(conn, s["project_id"], ids, allow_secret=False)
    n = must(conn.execute("select coalesce(max(revision), 0) + 1 n from engine.spec_revisions where spec_id = %s", [spec_id]).fetchone())["n"]
    r = must(conn.execute("""insert into engine.spec_revisions (spec_id, project_id, revision, content_markdown, attachment_ids, proposal,
                             proposal_digest, content_digest, created_by, author_kind, author_agent_id)
                             values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) returning *""",
                          [spec_id, s["project_id"], n, body["content_markdown"], ids, Jsonb(proposal), proposal_digest(proposal),
                           content_digest(body["content_markdown"], shas, proposal), None if author_agent_id else user["id"],
                           "agent" if author_agent_id else "user", author_agent_id]).fetchone())
    service.emit(conn, s["project_id"], r["id"], 1, "spec.revision_created", {"spec_id": str(spec_id), "revision": n}, cid)
    actor = f"runner:{author_agent_id}" if author_agent_id else f"user:{user['username']}"
    service.audit(conn, actor, "spec.revision", f"spec_revision:{r['id']}", f"revision {n}", cid)
    return revision_json(r)


def approve(conn: Conn, user: dict[str, Any], rev_id: Any, body: dict[str, Any], cid: str) -> dict[str, Any]:
    r = conn.execute("select * from engine.spec_revisions where id = %s for update", [rev_id]).fetchone()
    if not r:
        raise not_found("spec revision")
    role = access.require(conn, user, r["project_id"], "viewer", "spec revision")
    if access.RANK[role] < access.RANK["owner"]:
        raise ApiError(403, "forbidden", "only a project owner can approve a specification")
    if r["created_by"] == user["id"]:
        raise ApiError(403, "self_approval", "the author of a revision cannot approve it (four-eyes rule)")
    latest = must(conn.execute("select max(revision) m from engine.spec_revisions where spec_id = %s", [r["spec_id"]]).fetchone())["m"]
    if r["revision"] != latest:
        raise conflict("not_latest", "only the latest revision of a specification can be approved", latest=latest)
    if body["expected_version"] != r["version"]:
        raise conflict("version_conflict", "expected_version is stale", current_version=r["version"])
    if r["status"] != "draft":
        raise conflict("version_conflict", "revision already decided", status=r["status"])
    if body["digest"] != r["content_digest"]:
        raise conflict("digest_mismatch", "the digest does not match this revision's content")
    actor = f"user:{user['username']} (role {role})"
    decision = body["decision"]
    a = must(conn.execute("""insert into engine.approvals (project_id, subject, digest, policy_version, approver, decision, version, reason,
                             decided_at) values (%s,%s,%s,%s,%s,%s,2,%s,now()) returning *""",
                          [r["project_id"], f"spec_revision:{rev_id}", r["content_digest"], SPEC_POLICY, actor, decision,
                           body.get("reason")]).fetchone())
    if decision == "approve":
        conn.execute("""update engine.spec_revisions set status = 'superseded', version = version + 1
                        where spec_id = %s and status = 'approved'""", [r["spec_id"]])
        conn.execute("update engine.spec_revisions set status = 'approved', approval_id = %s, version = version + 1 where id = %s",
                     [a["id"], rev_id])
        service.emit(conn, r["project_id"], rev_id, int(r["version"]) + 1, "spec.approved", {"spec_id": str(r["spec_id"]),
                                                                                          "revision": r["revision"]}, cid)
    service.audit(conn, actor, f"spec.{decision}", f"spec_revision:{rev_id}", r["content_digest"], cid)
    return service.approval_json(a)


def materialize(conn: Conn, user: dict[str, Any], rev_id: Any, body: dict[str, Any], cid: str) -> dict[str, Any]:
    """All-or-nothing: validate the whole proposal, then create every task and edge in this transaction. A second confirm
    (any key) returns the same DAG: materializations is unique per revision."""
    r = conn.execute("select * from engine.spec_revisions where id = %s for update", [rev_id]).fetchone()
    if not r:
        raise not_found("spec revision")
    role = access.require(conn, user, r["project_id"], "operator", "spec revision")
    done = conn.execute("select task_ids from engine.materializations where revision_id = %s", [rev_id]).fetchone()
    if done:
        rows = conn.execute("select * from engine.tasks where id = any(%s) order by proposal_key", [done["task_ids"]]).fetchall()
        return {"items": [task_json(t) for t in rows], "replayed": True}
    if r["status"] != "approved":
        raise conflict("revision_not_approved", "only an approved revision can be turned into tasks", status=r["status"])
    if body["proposal_digest"] != r["proposal_digest"]:
        raise conflict("digest_mismatch", "proposal_digest does not match the approved proposal")
    proposal = dict(r["proposal"])
    errs = proposal_semantic_errors(proposal)
    if errs:
        raise ApiError(422, "invalid_proposal", "; ".join(f"{e['key']}: {e['reason']}" for e in errs[:10]), {"errors": errs[:50]})
    if not proposal["tasks"]:
        raise ApiError(422, "invalid_proposal", "the proposal has no tasks", {"errors": [{"key": "*", "reason": "empty"}]})
    actor = f"user:{user['username']} (role {role})"
    ids: dict[str, Any] = {}
    for t in proposal["tasks"]:
        row = must(conn.execute("""insert into engine.tasks (project_id, title, capability, acceptance_policy, priority, requirement_ids,
                                   created_by, spec_revision_id, proposal_key, approval_id, state)
                                   values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'HOLD') returning *""",
                                [r["project_id"], t["title"], t["capability"], SPEC_POLICY, t["priority"], t["requirement_ids"], user["id"],
                                 rev_id, t["key"], r["approval_id"]]).fetchone())
        ids[t["key"]] = row["id"]
        service.emit(conn, r["project_id"], row["id"], 1, "task.created", {"title": t["title"], "spec_revision_id": str(rev_id)}, cid)
    for t in proposal["tasks"]:
        if t.get("parent"):
            conn.execute("update engine.tasks set parent_task_id = %s where id = %s", [ids[t["parent"]], ids[t["key"]]])
        for d in t["depends_on"]:
            conn.execute("insert into engine.dependencies (project_id, task_id, prerequisite_id) values (%s,%s,%s)",
                         [r["project_id"], ids[t["key"]], ids[d]])
    conn.execute("insert into engine.materializations (revision_id, task_ids, created_by) values (%s,%s,%s)", [rev_id, list(ids.values()), actor])
    service.audit(conn, actor, "spec.materialize", f"spec_revision:{rev_id}", f"{len(ids)} tasks", cid)
    rows = conn.execute("select * from engine.tasks where id = any(%s) order by proposal_key", [list(ids.values())]).fetchall()
    return {"items": [task_json(t) for t in rows], "replayed": False}


def task_json(t: dict[str, Any]) -> dict[str, Any]:
    return service.task_json(t)


# ------------------------------------------------------------------ discussion (fake profile fixture agent)
def _fixture_turns() -> list[dict[str, Any]]:
    try:
        return list(json.loads(FIXTURE.read_text(encoding="utf-8"))["turns"])
    except (OSError, ValueError, KeyError):
        return []


def post_message(conn: Conn, user: dict[str, Any], spec_id: Any, body: dict[str, Any], cid: str) -> list[dict[str, Any]]:
    """Store the user's turn, then the fixture agent's reply. No workspace, task, attempt, lease or Git: nothing runs."""
    s = spec_for(conn, user, spec_id, "operator", lock=True)
    ids = [str(x) for x in body.get("attachment_ids", [])]
    _attachment_shas(conn, s["project_id"], ids, allow_secret=False)
    n = must(conn.execute("select coalesce(max(seq), 0) n from engine.spec_messages where spec_id = %s", [spec_id]).fetchone())["n"]
    out = [must(conn.execute("""insert into engine.spec_messages (spec_id, seq, author_kind, author, body_markdown, attachment_ids)
                                values (%s,%s,'user',%s,%s,%s) returning *""",
                             [spec_id, n + 1, user["username"], body["body_markdown"], ids]).fetchone())]
    if os.environ.get("CC_SPEC_AGENT") != "fixture":  # no discussion agent configured: say so, never pretend (SPEC §3.4)
        reply = {"body_markdown": "（未設定討論 agent：此環境沒有可用的規格討論 agent。訊息已保存。）"}
        turn = int(s["fixture_turn"])
    else:
        turns = _fixture_turns()
        turn = int(s["fixture_turn"])
        reply = turns[turn] if turn < len(turns) else {"body_markdown": "（fixture 對話已結束：沒有更多預設回覆。）"}
    out.append(must(conn.execute("""insert into engine.spec_messages (spec_id, seq, author_kind, author, body_markdown, proposal)
                                    values (%s,%s,'agent','fixture-agent',%s,%s) returning *""",
                                 [spec_id, n + 2, reply["body_markdown"], Jsonb(reply["proposal"]) if reply.get("proposal") else None]).fetchone()))
    conn.execute("update engine.specs set fixture_turn = fixture_turn + 1 where id = %s", [spec_id])
    service.emit(conn, s["project_id"], spec_id, n + 2, "spec.message", {"count": 2}, cid)
    return with_attachments(conn, [message_json(m) for m in out])


def with_attachments(conn: Conn, msgs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    ids = sorted({a for m in msgs for a in m["attachment_ids"]})
    rows = conn.execute("select id, filename, content_type, sensitivity from engine.attachments where id = any(%s::uuid[])", [ids]).fetchall() if ids else []
    meta = {str(r["id"]): {"id": str(r["id"]), "filename": r["filename"], "content_type": r["content_type"], "sensitivity": r["sensitivity"]}
            for r in rows}
    return [{**m, "attachments": [meta[a] for a in m["attachment_ids"] if a in meta]} for m in msgs]
