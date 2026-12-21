"""SPEC §3.2 card detail on the Planka card (v1 prototype, no Planka patch): the card description links to the Command Center
task page, and each stage result becomes one short comment. Long output stays in Command Center (SPEC §3.2).
Each comment ends with `cc-event:<outbox event id>` so a replayed outbox event never posts it twice."""
from __future__ import annotations

from typing import Any

MARKER = "cc-task:"
MAX_LEN = 2000
MAX_FINDINGS = 5


def description(task_id: str, link: str | None) -> str:
    head = f"{MARKER}{task_id}"
    return head if not link else f"{head}\n\n[在 Command Center 開啟任務詳情]({link})"


def is_marked(desc: str | None, task_id: str) -> bool:
    lines = (desc or "").strip().splitlines()
    return bool(lines) and lines[0].strip() == f"{MARKER}{task_id}"


def _findings(stage: dict[str, Any] | None) -> str:
    items = list((stage or {}).get("findings") or [])
    lines = [f"- [{str(f.get('severity', ''))[:12]}] {str(f.get('title', ''))[:160]}" for f in items[:MAX_FINDINGS]]
    if len(items) > MAX_FINDINGS:
        lines.append(f"- …另有 {len(items) - MAX_FINDINGS} 項，見 Command Center")
    return "\n".join(lines)


def _body(frm: str, to: str, p: dict[str, Any], facts: dict[str, Any]) -> str | None:
    if to == "REVIEW_QUEUED" and frm == "RUNNING":
        cand = facts.get("candidate_sha")
        return "**開發完成**，等待獨立審查。" + (f"\n候選 commit：`{cand[:12]}`" if cand else "")
    if frm == "REVIEWING" and to == "VALIDATION_QUEUED":
        return "**審查通過**，等待驗證。"
    if frm == "REVIEWING" and to in ("READY", "NEEDS_ATTENTION") and (facts.get("review") or {}).get("verdict") == "changes_requested":
        return "**審查要求修改**，將重新開發。\n" + _findings(facts.get("review"))
    if frm == "VALIDATING" and to == "MERGE_PENDING":
        return "**驗證通過**，等待 owner 核准合併。"
    if frm == "VALIDATING" and to in ("READY", "NEEDS_ATTENTION") and (facts.get("validation") or {}).get("verdict") == "fail":
        return "**驗證失敗**，將重新開發。\n" + _findings(facts.get("validation"))
    if to == "DONE":
        m = facts.get("merge_result") or {}
        smoke = "smoke 通過" if (m.get("smoke") or {}).get("status") == "pass" else "smoke 未通過"
        return f"**已合併**進 main：`{str(m.get('merged_sha', ''))[:12]}`；{smoke}。"
    if to == "NEEDS_ATTENTION":
        if p.get("reason") == "question":
            return None
        if p.get("reason") == "question_limit":
            return "**需要處理**：問題過多，請檢查規格"
        return f"**需要處理**：{str(p.get('reason') or '原因見 Command Center')[:300]}"
    if to == "CANCELED":
        return f"**已取消**（{str(p.get('actor') or '')[:80]}）。"
    return None


def note(event: dict[str, Any], facts: dict[str, Any], link: str | None) -> str | None:
    """Comment text for one task.transitioned event, or None for bookkeeping transitions."""
    p = event.get("payload") or {}
    body = _body(str(p.get("from")), str(p.get("to")), p, facts)
    if body is None:
        return None
    tail = (f"\n\n[詳情]({link})" if link else "") + f"\n\ncc-event:{event['event_id']}"
    return body[: MAX_LEN - len(tail)] + tail


def already_posted(comments: list[dict[str, Any]], event_id: str) -> bool:
    return any(f"cc-event:{event_id}" in str(c.get("text") or "") for c in comments)


def _detail(link: str | None) -> str:
    return f"\n\n[在 Command Center 開啟任務詳情]({link})" if link and len(link) <= MAX_LEN // 2 else ""


def plain_text(value: str) -> str:
    """Escape Markdown, including existing escapes and punctuation used by automatic links."""
    return "".join("\\" + ch if ch in "\\[]()!`<>:.@" else ch for ch in value)


def question_note(event_id: str, question: dict[str, Any], link: str | None) -> str:
    instruction = {
        "single": "請用選項編號回答，例如 `/cc answer 2`。",
        "multi": "請用逗號分隔選項編號，例如 `/cc answer 1,3`。",
        "text": "請輸入文字回答，例如 `/cc answer 你的答案`。",
    }[question["kind"]]
    if question["requires_owner"]:
        instruction += " 此題限專案 owner 回答。"
    heading = "**等待回答**\n"
    tail = f"\n\n{instruction}{_detail(link)}\n\ncc-event:{event_id}\ncc-question:{question['id']}"
    budget = MAX_LEN - len(heading) - len(tail)
    options = [f"\n{opt['key']}. {plain_text(opt['label'])}" for opt in question["options"]]
    prompt = plain_text(question["prompt"])[: budget - sum(min(len(line), 60) for line in options)]
    width = (budget - len(prompt)) // len(options) if options else 0
    lines = "".join(line[:width] for line in options)
    return f"{heading}{prompt}{lines}{tail}"


def answered_note(event_id: str, question: dict[str, Any], link: str | None) -> str:
    answer = question["answer"]
    summary = "，".join(part for part in (",".join(answer["selected"]), answer["text"]) if part)
    prefix = "已回答："
    author = question.get("answered_by_username") or "Command Center 使用者"
    tail = f"（由 {plain_text(author[:120])}）{_detail(link)}\n\ncc-event:{event_id}"
    return prefix + plain_text(summary)[: MAX_LEN - len(prefix) - len(tail)] + tail


def reply_note(comment_id: str, result: str) -> str:
    tail = f"\n\ncc-reply:{comment_id}"
    return result[: MAX_LEN - len(tail)] + tail


def marker_comment(comments: list[dict[str, Any]], marker: str, service_user_id: str) -> dict[str, Any] | None:
    return next((c for c in comments if str(c.get("userId")) == service_user_id and (c.get("text") or "").splitlines()[-1:] == [marker]), None)
