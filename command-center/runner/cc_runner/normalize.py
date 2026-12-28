"""Provider JSONL -> normalized runner events (SPEC §6.1, contracts/schemas/runner-event.schema.json).

Rules:
- Every provider line becomes exactly one event; nothing a provider prints can crash the runner.
- Lines that are not a JSON object -> kind=malformed; JSON objects of an unrecognized type -> kind=unknown.
  Both keep raw_ref (pointer into the redacted raw log), never the raw text itself.
- A provider "result" is only `progress` (success) or `error` (with failure_class). `finished` is produced
  ONLY by finish_event() from the real process exit status; model text can never claim completion.
- Text copied into event data is redacted and truncated.
"""
from __future__ import annotations

import json
import re
from typing import Any

Ctx = dict[str, Any]
MAX_TEXT = 2000

_SECRET_PATTERNS = [
    re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}"),
    re.compile(r"glpat-[A-Za-z0-9_\-]{16,}"),
    re.compile(r"sk-(?:ant-)?[A-Za-z0-9_\-]{16,}"),
    re.compile(r"xox[abprs]-[A-Za-z0-9\-]{10,}"),
    re.compile(r"AKIA[0-9A-Z]{16}"),
    re.compile(r"(?i)bearer\s+[A-Za-z0-9._\-]{12,}"),
    re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----", re.S),
    re.compile(r"eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}"),
    # Notion integration tokens: letters and digits only after the prefix (the Engine's ci_log._SECRETS has the same two)
    re.compile(r"\bntn_[A-Za-z0-9]{30,}"),
    re.compile(r"\bsecret_[A-Za-z0-9]{40,}"),
]


# key = value / "key": "value" / KEY_TOKEN=value: keep the key, hide the value (internal review R5)
_KEY_VALUE = re.compile(r"""(?ix)
    (["']?[A-Za-z0-9_.\-]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|credential)s?["']?\s*[=:]\s*)
    (["']?)(?!(?:\d+(?:\.\d+)?|true|false|null)\b)[^\s"',;}]+""")


def redact(text: str, limit: int = MAX_TEXT) -> str:
    """Secrets masked, then the first `limit` characters (event data keeps MAX_TEXT; a prompt may ask for more)."""
    for p in _SECRET_PATTERNS:
        text = p.sub("[REDACTED]", text)
    text = _KEY_VALUE.sub(lambda m: f"{m.group(1)}{m.group(2)}[REDACTED]", text)
    return text[:limit]


def classify(*texts: object) -> str | None:
    """Map provider error text/codes to the contract failure classes (SPEC §5.2)."""
    t = " ".join(str(x) for x in texts if x).lower()
    if any(k in t for k in ("authentication", "invalid api key", "/login", "unauthorized", "auth_required", "not logged in")):
        return "auth_required"
    if "429" in t or "rate_limit" in t or "rate limit" in t:
        return "provider_429"
    if "quota" in t or "insufficient_quota" in t:
        return "quota_exhausted"
    if "permission denied" in t or "forbidden" in t:
        return "permission_denied"
    if any(k in t for k in ("500", "502", "503", "overloaded", "internal server error")):
        return "provider_5xx"
    return None


def _base(kind: str, ctx: Ctx) -> dict[str, Any]:
    e: dict[str, Any] = {"attempt_id": ctx["attempt_id"], "epoch": ctx["epoch"], "seq": ctx["seq"], "kind": kind, "at": ctx["at"]}
    if ctx.get("raw_ref"):
        e["raw_ref"] = ctx["raw_ref"]
    return e


def _ev(kind: str, ctx: Ctx, data: dict[str, Any] | None = None, failure_class: str | None = None) -> dict[str, Any]:
    e = _base(kind, ctx)
    if data is not None:
        e["data"] = data
    if failure_class:
        e["failure_class"] = failure_class
    return e


_RETRY_AFTER = re.compile(r"(?i)retry[- ]after[:\s]*(\d{1,6})\s*s?")


def retry_after_s(*texts: object) -> int | None:
    """Seconds from a 'Retry-After: N' / 'retry after Ns' hint, if the provider gave one (never invented)."""
    for t in texts:
        m = _RETRY_AFTER.search(str(t or ""))
        if m:
            return int(m.group(1))
    return None


def _error(ctx: Ctx, text: object, code: object = None) -> dict[str, Any]:
    fc = classify(code, text)
    data: dict[str, Any] = {"message": redact(str(text or "")), **({"code": redact(str(code))} if code else {})}
    ra = retry_after_s(text, code) if fc == "provider_429" else None
    if ra is not None:
        data["retry_after_s"] = ra
    return _ev("error", ctx, data, fc)


VERDICTS = frozenset({"accept", "changes_requested", "pass", "fail"})


def _finding(f: dict[str, Any]) -> dict[str, Any]:
    """S3 shape {severity, title}, plus the SPEC §6.2 review fields when present and correctly typed (ADR-0018 §5).
    Wrongly typed fields are dropped, never coerced: the Engine then refuses the review instead of guessing."""
    out: dict[str, Any] = {"severity": redact(str(f.get("severity", "")))[:20], "title": redact(str(f.get("title", "")))[:300]}
    if isinstance(f.get("path"), str):
        out["path"] = redact(f["path"])[:300]
    if "line" in f and (f["line"] is None or (isinstance(f["line"], int) and not isinstance(f["line"], bool))):
        out["line"] = f["line"]
    if isinstance(f.get("reason"), str):
        out["reason"] = redact(f["reason"])[:2000]
    if isinstance(f.get("test_gap"), bool):
        out["test_gap"] = f["test_gap"]
    return out


_PARAGRAPH_BRACE = re.compile(r"\n[ \t]*\n\{")


def _json_object(text: str) -> dict[str, Any] | None:
    """`text` as exactly one JSON object, else None."""
    if not text.startswith("{"):
        return None
    try:
        o = json.loads(text)
    except (ValueError, RecursionError):
        return None
    return o if isinstance(o, dict) else None


_FENCED_JSON = re.compile(r"```(?:json)?[ \t]*\n(\{.*\})[ \t]*\n```\s*\Z", re.S)


def _message(ctx: Ctx, text: str) -> dict[str, Any]:
    """An agent message; a review/validation stage verdict (ADR-0012 §5) is a JSON object {"cc_verdict", "findings"}."""
    data: dict[str, Any] = {"text": redact(text)}
    body = text.strip()
    o = _json_object(body)
    if o is None:  # a real model often explains first (ADR-0027): the verdict is then the fenced or bare LAST paragraph
        fenced = _FENCED_JSON.search(body)
        if fenced:  # only the LAST fence: an earlier fenced example must not be joined to it
            o = _json_object(fenced.group(1).rsplit("```", 1)[-1].split("\n", 1)[-1].strip() if "```" in fenced.group(1) else fenced.group(1))
        else:
            for m in _PARAGRAPH_BRACE.finditer(body):  # the first paragraph start from which the rest is one JSON object
                o = _json_object(body[m.end() - 1:])
                if o is not None:
                    break
    if isinstance(o, dict) and isinstance(o.get("cc_verdict"), str) and o["cc_verdict"] in VERDICTS:
        raw_findings = o.get("findings")
        findings: list[Any] = raw_findings if isinstance(raw_findings, list) else []
        data["verdict"] = o["cc_verdict"]
        data["findings"] = [_finding(f) for f in findings[:50] if isinstance(f, dict)]
        refs = o.get("evidence_refs")
        if isinstance(refs, list):
            data["evidence_refs"] = [redact(r)[:200] for r in refs[:20] if isinstance(r, str)]
        cand = o.get("candidate_sha")  # ADR-0013 §1: the commit the stage actually checked
        if isinstance(cand, str) and re.fullmatch(r"[0-9a-f]{40}", cand):
            data["candidate_sha"] = cand
    return _ev("message", ctx, data)


def verdict_of(events: list[dict[str, Any]]) -> dict[str, Any] | None:
    """The last structured verdict of an attempt's events, if any."""
    for e in reversed(events):
        d = e.get("data") or {}
        if e.get("kind") == "message" and d.get("verdict") in VERDICTS:
            out = {"verdict": d["verdict"], "findings": list(d.get("findings") or []), "candidate_sha": d.get("candidate_sha")}
            if d.get("evidence_refs"):   # ADR-0018 §5: only when the provider cited evidence
                out["evidence_refs"] = list(d["evidence_refs"])
            return out
    return None


def _claude(o: dict[str, Any], ctx: Ctx) -> dict[str, Any]:
    t = o.get("type")
    if t == "system":
        return _ev("session", ctx, {"session_id": str(o.get("session_id", "")), "subtype": str(o.get("subtype", ""))})
    if t in ("assistant", "user"):
        content = (o.get("message") or {}).get("content")
        if not isinstance(content, list) or not content or not isinstance(content[0], dict):
            return _ev("unknown", ctx, {"provider_type": str(t)})
        c = content[0]
        if c.get("type") == "text":
            return _message(ctx, str(c.get("text", "")))
        if c.get("type") == "tool_use":
            return _ev("tool_start", ctx, {"tool": str(c.get("name", "")), "tool_id": str(c.get("id", ""))})
        if c.get("type") == "tool_result":
            return _ev("tool_end", ctx, {"tool_id": str(c.get("tool_use_id", "")), "is_error": bool(c.get("is_error"))})
        return _ev("unknown", ctx, {"provider_type": f"{t}/{c.get('type')}"})
    if t == "result":
        if o.get("subtype") == "success" and not o.get("is_error"):
            return _ev("progress", ctx, {"result": "success"})
        return _error(ctx, o.get("result"), o.get("error"))
    return _ev("unknown", ctx, {"provider_type": redact(str(t))[:100]})


def _codex(o: dict[str, Any], ctx: Ctx) -> dict[str, Any]:
    t = o.get("type")
    if t == "thread.started":
        return _ev("session", ctx, {"session_id": str(o.get("thread_id", ""))})
    if t == "turn.started":
        return _ev("progress", ctx, {"phase": "turn_started"})
    if t in ("item.started", "item.completed"):
        item: dict[str, Any] = o["item"] if isinstance(o.get("item"), dict) else {}
        it = item.get("type")
        if it == "agent_message" and t == "item.completed":
            return _message(ctx, str(item.get("text", "")))
        if it == "command_execution":
            if t == "item.started":
                return _ev("tool_start", ctx, {"tool": "command_execution", "tool_id": str(item.get("id", ""))})
            return _ev("tool_end", ctx, {"tool_id": str(item.get("id", "")), "is_error": item.get("exit_code") not in (0, None)})
        return _ev("unknown", ctx, {"provider_type": f"{t}/{it}"})
    if t == "turn.completed":
        return _ev("progress", ctx, {"result": "success"})
    if t == "error":
        return _error(ctx, o.get("message"), o.get("code"))
    if t == "turn.failed":
        err: dict[str, Any] = o["error"] if isinstance(o.get("error"), dict) else {}
        return _error(ctx, err.get("message"), err.get("code"))
    return _ev("unknown", ctx, {"provider_type": redact(str(t))[:100]})


def message_text(dialect: str, line: str) -> str | None:
    """The whole text of an agent message line, else None. The message event keeps only its first MAX_TEXT characters."""
    try:
        o = json.loads(line)
    except (ValueError, RecursionError):
        return None
    if not isinstance(o, dict):
        return None
    if dialect == "codex":
        item = o.get("item")
        if o.get("type") == "item.completed" and isinstance(item, dict) and item.get("type") == "agent_message":
            return str(item.get("text", ""))
        return None
    content = (o.get("message") or {}).get("content") if isinstance(o.get("message"), dict) else None
    if o.get("type") in ("assistant", "user") and isinstance(content, list) and content and isinstance(content[0], dict) \
            and content[0].get("type") == "text":
        return str(content[0].get("text", ""))
    return None


def normalize_line(dialect: str, line: str, ctx: Ctx) -> dict[str, Any]:
    try:
        o = json.loads(line)
    except (ValueError, RecursionError):
        return _ev("malformed", ctx, {"bytes": len(line.encode())})
    if not isinstance(o, dict):
        return _ev("malformed", ctx, {"bytes": len(line.encode())})
    try:
        return _claude(o, ctx) if dialect == "claude" else _codex(o, ctx)
    except (AttributeError, TypeError, KeyError):  # well-formed JSON in an unexpected shape
        return _ev("unknown", ctx, {"provider_type": "unparseable_shape"})


def finish_event(exit_code: int, ctx: Ctx) -> dict[str, Any]:
    """The only source of kind=finished: the real process exit status (negative = killed by signal)."""
    return _ev("finished", ctx, {"exit_code": int(exit_code)})
