"""Agent questions and human answers (ADR-0020). See docs/dev/F1F2-CONTRACT.md §2.1."""
from __future__ import annotations

import os
import re
from typing import Any

from psycopg.types.json import Jsonb

from cc_engine.db.conn import Conn, must
from cc_engine.domain import access, fleet, service
from cc_engine.domain.errors import ApiError, conflict, not_found

MAX_PER_TASK = int(os.environ.get("CC_MAX_QUESTIONS_PER_TASK", "5"))
REMIND_S = int(os.environ.get("CC_QUESTION_REMIND_S", "86400"))


PAYLOAD_FIELDS = frozenset({"kind", "prompt", "options", "min_select", "max_select", "requires_owner"})
_INVALID_CHARS = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f\ud800-\udfff]")


def _valid_field(value: Any, limit: int) -> bool:
    return isinstance(value, str) and len(value) <= limit and bool(value.strip()) and not _INVALID_CHARS.search(value)


def validate_payload(p: dict[str, Any]) -> list[str]:
    if not isinstance(p, dict) or p.keys() - PAYLOAD_FIELDS:
        return ["invalid question object or unknown fields"]
    kind = p.get("kind")
    if kind not in ("single", "multi", "text"):
        return ["kind must be single, multi or text"]
    errors = []
    prompt = p.get("prompt")
    if not _valid_field(prompt, 1000):
        errors.append("prompt must contain 1–1000 characters")
    options = p.get("options", [] if kind == "text" else None)
    if not isinstance(options, list):
        return errors + ["options must be an array"]
    count = len(options)
    if kind == "text" and count:
        errors.append("text questions cannot have options")
    elif kind != "text" and not 2 <= count <= 8:
        errors.append("choice questions must have 2–8 options")
    for i, option in enumerate(options, 1):
        if not isinstance(option, dict) or option.get("key") != str(i):
            errors.append(f"option {i} must have key {i} as a string")
        elif option.keys() != {"key", "label"} or not _valid_field(option.get("label"), 200):
            errors.append(f"option {i} must contain only key and a nonblank label of 1–200 characters")
    minimum, maximum = _bounds(p, count)
    if type(minimum) is not int or type(maximum) is not int:
        errors.append("selection bounds must be integers")
    elif kind == "single" and (minimum, maximum) != (1, 1):
        errors.append("single questions must select exactly one option")
    elif kind == "multi" and not 1 <= minimum <= maximum <= count:
        errors.append("multi questions must satisfy 1 <= min_select <= max_select <= option count")
    elif kind == "text" and (minimum, maximum) != (0, 0):
        errors.append("text questions must have zero selection bounds")
    if not isinstance(p.get("requires_owner", False), bool):
        errors.append("requires_owner must be boolean")
    return errors


def _bounds(p: dict[str, Any], count: int) -> tuple[int, int]:
    lo, hi = {"single": (1, 1), "multi": (1, count), "text": (0, 0)}[p["kind"]]
    return p.get("min_select", lo), p.get("max_select", hi)


def _text_errors(text: str | None) -> list[str]:
    if text is not None and not isinstance(text, str):
        return ["text must be a string or null"]
    if text is not None and len(text) > 2000:
        return ["text must contain at most 2000 characters"]
    if text and re.search(r"[\x00\ud800-\udfff]", text):
        return ["invalid text characters"]
    return []


def validate_answer(q: dict[str, Any], selected: list[str], text: str | None) -> list[str]:
    errors = _text_errors(text)
    if errors:
        return errors
    if not isinstance(selected, list) or not all(isinstance(key, str) for key in selected):
        return ["selected must be an array of string keys"]
    if q["kind"] == "text":
        return [] if not selected and text and text.strip() else ["text questions require nonblank text and no selections"]
    errors = []
    keys = {option["key"] for option in q["options"]}
    if len(set(selected)) != len(selected):
        errors.append("selected keys must be unique")
    if any(key not in keys for key in selected):
        errors.append("selected contains an unknown option key")
    lo, hi = _bounds(q, len(keys))
    if not lo <= len(selected) <= hi:
        errors.append(f"select between {lo} and {hi} options")
    return errors


_QUESTION_ROWS = """select q.*, a.unix_user as agent_unix_user, u.username as answered_by_username
                    from engine.task_questions q join engine.agents a on a.id = q.agent_id
                    left join engine.users u on u.id = q.answered_by"""


def ask(conn: Conn, t: dict[str, Any], att: dict[str, Any], agent: dict[str, Any], payload: dict[str, Any], cid: str) -> dict[str, Any]:
    errors = validate_payload(payload)
    if errors:
        raise ApiError(422, "validation_failed", "invalid question", {"reasons": errors})
    current_revision = t.get("spec_revision_id")
    count = must(conn.execute("""select count(*) as n from engine.task_questions
                                 where task_id = %s and spec_revision_id is not distinct from %s::uuid""",
                              [t["id"], current_revision]).fetchone())["n"]
    actor = f"runner:{agent['id']}"
    links = {"project_id": t["project_id"], "task_id": t["id"], "attempt_id": att["id"]}
    if count >= MAX_PER_TASK:
        fleet.raise_attention(conn, f"question_limit:{t['id']}", "warning", "問題過多，請檢查規格", **links)
        service.transition(conn, t, "NEEDS_ATTENTION", actor, cid, "question_limit")
        return {"limit_exceeded": True}

    options = [{"key": option["key"], "label": option["label"]} for option in payload.get("options", [])]
    lo, hi = _bounds(payload, len(options))
    q = must(conn.execute("""insert into engine.task_questions
                               (task_id, attempt_id, agent_id, spec_revision_id, kind, prompt, options, min_select, max_select,
                                requires_owner, remind_at)
                             values (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,engine.now() + make_interval(secs => %s)) returning *""",
                          [t["id"], att["id"], agent["id"], current_revision, payload["kind"], payload["prompt"], Jsonb(options), lo, hi,
                           payload.get("requires_owner", False), REMIND_S]).fetchone())
    dedup_key = f"question:{t['id']}"
    fleet.raise_attention(conn, dedup_key, "info", "等你回答", kind="question", **links)
    new = service.transition(conn, t, "NEEDS_ATTENTION", actor, cid, "question")
    result = question_json({**q, "agent_unix_user": agent["unix_user"]})
    service.emit(conn, t["project_id"], t["id"], new["version"], "task.question_asked",
                 {"task_id": str(t["id"]), "question_id": result["id"], "question": result}, cid)
    return result


def answer(conn: Conn, user: dict[str, Any], task_id: Any, question_id: Any, body: dict[str, Any], key: str, cid: str) -> tuple[int, dict[str, Any]]:
    t = service.lock_task(conn, task_id)
    role = access.require(conn, user, t["project_id"], "operator", "task")
    q = conn.execute(_QUESTION_ROWS + " where q.id = %s and q.task_id = %s for update of q", [question_id, task_id]).fetchone()
    if not q:
        raise not_found("question")
    if q["requires_owner"] and role != "owner":
        raise ApiError(403, "forbidden", "owner role required")
    text = body.get("text")
    errors = _text_errors(text)
    if errors:
        raise ApiError(422, "validation_failed", "invalid answer", {"reasons": errors})
    scope = f"answer:{q['id']}"
    digest, previous = service.idempotent(conn, scope, key, {**body, "user_id": str(user["id"])})
    if previous:
        return previous
    if q["state"] != "open" or t["state"] != "NEEDS_ATTENTION":
        raise conflict("version_conflict", "question is no longer open")
    expected = body.get("expected_version")
    if type(expected) is not int or expected < 1:
        raise ApiError(422, "validation_failed", "expected_version must be a positive integer")
    if expected != q["version"]:
        raise conflict("version_conflict", "expected_version is stale", current_version=q["version"])
    spec_change = body.get("spec_change", False)
    if not isinstance(spec_change, bool):
        raise ApiError(422, "validation_failed", "spec_change must be boolean")

    actor = f"user:{user['username']}"
    dedup_key = f"question:{t['id']}"
    if spec_change:
        # a repeat without text keeps the note that is already there (R8-N2)
        changed = must(conn.execute("""update engine.task_questions set spec_change_requested = true,
                                       spec_change_note = coalesce(%s, spec_change_note), version = version + 1
                                       where id = %s returning *""", [text, q["id"]]).fetchone())
        note = changed["spec_change_note"]
        message = "需要修改規格" + (f"：{note[:200]}" if note else "")
        conn.execute("""update engine.attentions set state = 'open', message = %s, last_seen_at = clock_timestamp(),
                        resolved_at = null, resolved_by = null, resolution = null where dedup_key = %s""", [message, dedup_key])
        service.audit(conn, actor, "task.question_spec_change", f"question:{q['id']}", f"requested：{text}" if text else "requested", cid)
    else:
        selected = body.get("selected", [])
        errors = validate_answer(q, selected, text)
        if errors:
            raise ApiError(422, "validation_failed", "invalid answer", {"reasons": errors})
        changed = must(conn.execute("""update engine.task_questions
                                       set state = 'answered', answer = %s, answered_by = %s, answered_at = engine.now(), version = version + 1
                                       where id = %s returning *""", [Jsonb({"selected": selected, "text": text}), user["id"], q["id"]]).fetchone())
        q["answered_by_username"] = user["username"]
        fleet.resolve_key(conn, dedup_key, actor, "question answered")
        t = service.transition(conn, t, "READY", actor, cid, "question answered")
        service.audit(conn, actor, "task.question_answered", f"question:{q['id']}", "answered", cid)

    result = question_json({**q, **changed, "can_answer": spec_change})
    if not spec_change:
        service.emit(conn, t["project_id"], t["id"], t["version"], "task.question_answered",
                     {"task_id": str(t["id"]), "question_id": result["id"], "question": result}, cid)
    response = {"question": result, "task": {"state": t["state"], "version": t["version"]}}
    service.remember(conn, scope, key, digest, 200, response)
    return 200, response


def cancel_open(conn: Conn, t: dict[str, Any], reason: str, cid: str | None) -> None:
    """Call before updating a locked task to its next version. The task trigger resolves the attention."""
    closed = conn.execute("""update engine.task_questions set state = 'canceled', version = version + 1
                             where task_id = %s and state = 'open' returning id""", [t["id"]]).fetchone()
    if closed:
        service.emit(conn, t["project_id"], t["id"], t["version"] + 1, "task.question_canceled",
                     {"task_id": str(t["id"]), "question_id": str(closed["id"]), "reason": reason}, cid)


def open_question(conn: Conn, task_id: Any) -> dict[str, Any] | None:
    return conn.execute(_QUESTION_ROWS + " where q.task_id = %s and q.state = 'open'", [task_id]).fetchone()


def list_for_task(conn: Conn, task_id: Any) -> list[dict[str, Any]]:
    return conn.execute(_QUESTION_ROWS + " where q.task_id = %s order by q.asked_at desc, q.id desc", [task_id]).fetchall()


def clarifications(conn: Conn, t: dict[str, Any]) -> list[dict[str, Any]]:
    rows = conn.execute(_QUESTION_ROWS + """ where q.task_id = %s and q.state = 'answered'
                        and q.spec_revision_id is not distinct from %s::uuid order by q.asked_at, q.id""",
                        [t["id"], t.get("spec_revision_id")]).fetchall()
    return [{"question_id": str(q["id"]), "kind": q["kind"], "prompt": q["prompt"], "options": q["options"],
             **q["answer"], "answered_by": q["answered_by_username"], "answered_at": service.iso(q["answered_at"])} for q in rows]


def remind_due(conn: Conn, cid: str | None = None) -> int:
    due = conn.execute("""select q.id, q.task_id, q.version, t.project_id from engine.task_questions q
                          join engine.tasks t on t.id = q.task_id
                          where q.state = 'open' and not q.reminded and q.remind_at <= engine.now() and t.state = 'NEEDS_ATTENTION'
                          order by q.remind_at, q.id limit 500 for update of q skip locked""").fetchall()
    for q in due:
        attention = conn.execute("""update engine.attentions set
                                    severity = case severity when 'info' then 'warning' else 'critical' end,
                                    state = 'open', last_seen_at = clock_timestamp(),
                                    resolved_at = null, resolved_by = null, resolution = null
                                    where dedup_key = %s returning id, severity""", [f"question:{q['task_id']}"]).fetchone()
        conn.execute("update engine.task_questions set reminded = true where id = %s", [q["id"]])
        if attention:
            service.emit(conn, q["project_id"], attention["id"], q["version"], "attention.raised",
                         {"task_id": str(q["task_id"]), "kind": "question", "severity": attention["severity"]}, cid)
    return len(due)


def question_json(q: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(q["id"]), "task_id": str(q["task_id"]), "attempt_id": str(q["attempt_id"]), "agent_id": str(q["agent_id"]),
            "agent_unix_user": q["agent_unix_user"], "kind": q["kind"], "prompt": q["prompt"], "options": q["options"],
            "min_select": q["min_select"], "max_select": q["max_select"], "requires_owner": q["requires_owner"], "state": q["state"],
            "spec_change_note": q.get("spec_change_note"),
            "spec_change_requested": q["spec_change_requested"], "answer": q["answer"], "answered_by_username": q.get("answered_by_username"),
            "asked_at": service.iso(q["asked_at"]), "answered_at": service.iso(q["answered_at"]), "version": q["version"],
            "can_answer": q.get("can_answer", False)}
