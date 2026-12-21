"""Parse and execute the fixed card comment commands (ADR-0020 and ADR-0021)."""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from cc_engine.adapters.planka.cardnotes import MAX_LEN, plain_text
from cc_engine.db.conn import Conn
from cc_engine.domain import access, questions, service
from cc_engine.domain.errors import ApiError

log = logging.getLogger("cc_engine.planka")

HELP_TEXT = (
    "可用指令：`/cc answer 2`、`/cc answer 1,3`、`/cc answer 文字`、"
    "`/cc retry`、`/cc hold`、`/cc ready`、`/cc cancel`、"
    "`/cc assign 帳號或短 ID`、`/cc assign auto`、`/cc help`。"
)
_TASK_COMMANDS = {
    "retry": "已要求重試",
    "hold": "已暫停任務",
    "ready": "已要求將任務排入佇列",
    "cancel": "已要求取消任務",
}
_SHORT_ID = re.compile(r"[0-9a-fA-F]{4,8}")


@dataclass(frozen=True)
class Command:
    name: str
    args: tuple[str, ...] = ()
    text: str | None = None


def parse(comment_text: str) -> Command | None:
    if not comment_text.startswith("/cc "):
        return None
    if len(comment_text) > MAX_LEN:
        return Command("help")
    name, _, arg = comment_text[4:].partition(" ")
    if comment_text[4:] in (*_TASK_COMMANDS, "help"):
        return Command(name)
    if name == "assign" and (_SHORT_ID.fullmatch(arg) or re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", arg)):
        return Command(name, (arg,))
    if name == "answer" and arg and arg == arg.strip() and arg.splitlines() == [arg] and "\x00" not in arg:
        if re.fullmatch(r"[0-9]+(?:,[0-9]+)*", arg):
            return Command(name, tuple(arg.split(",")))
        return Command(name, text=arg)
    return Command("help")


def _agent_id(conn: Conn, project_id: Any, selector: str) -> str | None:
    if selector == "auto":
        return None
    prefix = selector.lower() if _SHORT_ID.fullmatch(selector) else None
    agents = conn.execute("""select a.id, a.unix_user from engine.agents a
                             join engine.agent_projects ap on ap.agent_id = a.id
                             where ap.project_id = %s and (a.unix_user = %s or starts_with(a.id::text, %s))""",
                          [project_id, selector, prefix]).fetchall()
    matches = [agent for agent in agents if agent["unix_user"] == selector] or agents
    if not matches:
        raise ApiError(422, "agent_not_found", "no matching agent")
    if len(matches) > 1:
        raise ApiError(422, "agent_ambiguous", "ambiguous agent selector")
    return str(matches[0]["id"])


def _refusal(err: ApiError, command: str) -> str:
    by_code = {
        "agent_not_found": "找不到指定的 agent",
        "agent_ambiguous": "符合的 agent 有多位，請使用可唯一識別的短 ID。",
        "invalid_transition": "任務目前狀態不允許此操作。",
        "unconfirmed_stop": "前一次執行尚未確認停止，暫時不能重試。",
        "approval_required": "目前的任務定義尚未核准。",
        "spec_not_approved": "任務使用的規格版本尚未核准。",
        "spec_revision_changed": "規格在任務核准後已更新，請重新核准並重新規劃任務。",
        "merge_in_progress": "候選成果正在合併，暫時不能取消任務。",
        "already_merged": "候選成果已合併，請到 Command Center 確認合併紀錄。",
        "idempotency_conflict": "此留言已用於另一筆操作，請重新留言。",
        "question_owner_required": "這個問題只能由專案 owner 回答。",
    }
    if err.code in by_code:
        return by_code[err.code]
    if err.status == 403:
        return "此指令需要專案 operator 或 owner 權限。"
    if err.status == 404:
        return "找不到任務或問題，或你的帳號沒有專案存取權限。"
    if err.status == 409:
        if command == "answer":
            return "問題已處理或版本已更新，請確認目前待回答的問題。"
        if command == "assign" and err.details.get("state"):
            return "只能在任務派工前指定 agent。"
        return "任務狀態或版本已更新，請確認後再留言。"
    if err.status == 422:
        reasons = err.details.get("reasons")
        if command == "assign" and isinstance(reasons, list) and reasons:
            return "無法指定 agent：" + "、".join(" ".join(str(reason).split()) for reason in reasons) + "。"
        if command == "answer":
            return "答案不符合題目要求，請確認回答方式、選項或選擇數量。"
        return "目前的任務條件不允許此操作，請到 Command Center 查看詳情。"
    return "Command Center 暫時無法處理此指令，請稍後再試。"


def follows_question(question: dict[str, Any], comment_id: str, created_at: str | None) -> bool:
    try:
        if posted := question.get("planka_comment_id"):
            return int(comment_id) > int(posted)
        asked = question.get("asked_at")
        return isinstance(asked, datetime) and isinstance(created_at, str) and datetime.fromisoformat(created_at) > asked
    except (ValueError, TypeError):
        return False


def _answer(conn: Conn, user: dict[str, Any], task: dict[str, Any], cmd: Command, key: str, cid: str) -> str:
    task_id = task["id"]
    question = questions.open_question(conn, task_id)
    if question is None:
        return "目前沒有待回答的問題。"
    if not follows_question(question, cid.removeprefix("planka-"), task.get("comment_created_at")):
        return "此留言早於目前待回答的問題，請針對新問題重新回答"
    selected = list(cmd.args)
    answer_text = cmd.text
    if question["kind"] == "text" and selected:
        answer_text, selected = ",".join(selected), []
    body = {"selected": selected, "text": answer_text, "expected_version": question["version"], "spec_change": False}
    try:
        questions.answer(conn, user, task_id, question["id"], body, key, cid)
    except ApiError as err:
        if err.status == 403 and question.get("requires_owner"):
            raise ApiError(403, "question_owner_required", "owner role required") from err
        raise
    return f"已回答問題：{plain_text(question['prompt'][:40])} → {plain_text(answer_text or ','.join(selected))}"


def execute(conn: Conn, user: dict[str, Any] | None, task: dict[str, Any], cmd: Command, cid: str) -> str:
    if user is None:
        return "你的 Planka 帳號尚未對應 Command Center 帳號"
    if cmd.name == "help":
        return HELP_TEXT
    try:
        # Roll back any partial writes before turning the exception into a reply.
        with conn.transaction():
            role = access.require(conn, user, task["project_id"], "operator", "task")
            key = f"planka:{cid}"
            if cmd.name == "answer":
                return _answer(conn, user, task, cmd, key, cid)
            body: dict[str, Any] = {"command": cmd.name, "expected_version": task["version"]}
            if cmd.name == "assign":
                body["agent_id"] = _agent_id(conn, task["project_id"], cmd.args[0])
                message = "已恢復自動派工" if body["agent_id"] is None else "已指定 agent"
            else:
                message = _TASK_COMMANDS[cmd.name]
            _, result = service.run_command(conn, task["id"], key, body, f"user:{user['username']} (role {role})", cid)
            if cmd.name == "ready" and result.get("state") == "BLOCKED":
                return "任務的前置條件尚未滿足，已標記為阻塞。"
            return f"{message}。"
    except ApiError as err:
        return _refusal(err, cmd.name)
    except Exception as err:  # noqa: BLE001 - a card command must not stop the inbox worker
        log.warning("card command %s failed: %s", cid, type(err).__name__)
        return "Command Center 暫時無法處理此指令，請稍後再試。"
