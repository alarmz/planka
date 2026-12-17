"""Agent questions and human answers (ADR-0020). Interface stub: see docs/dev/F1F2-CONTRACT.md §2.1 (work package P1 implements it)."""
from __future__ import annotations

import os
from typing import Any

MAX_PER_TASK = int(os.environ.get("CC_MAX_QUESTIONS_PER_TASK", "5"))
REMIND_S = int(os.environ.get("CC_QUESTION_REMIND_S", "86400"))

Conn = Any


def validate_payload(p: dict[str, Any]) -> list[str]:
    raise NotImplementedError


def validate_answer(q: dict[str, Any], selected: list[str], text: str | None) -> list[str]:
    raise NotImplementedError


def ask(conn: Conn, t: dict[str, Any], att: dict[str, Any], agent: dict[str, Any], payload: dict[str, Any], cid: str) -> dict[str, Any]:
    raise NotImplementedError


def answer(conn: Conn, user: dict[str, Any], task_id: Any, question_id: Any, body: dict[str, Any], key: str, cid: str) -> tuple[int, dict[str, Any]]:
    raise NotImplementedError


def open_question(conn: Conn, task_id: Any) -> dict[str, Any] | None:
    raise NotImplementedError


def list_for_task(conn: Conn, task_id: Any) -> list[dict[str, Any]]:
    raise NotImplementedError


def clarifications(conn: Conn, t: dict[str, Any]) -> list[dict[str, Any]]:
    raise NotImplementedError


def remind_due(conn: Conn, cid: str | None = None) -> int:
    raise NotImplementedError


def question_json(q: dict[str, Any]) -> dict[str, Any]:
    raise NotImplementedError
