"""PM-1 cross-project tasks."""
import re
from typing import Annotated, Any
from uuid import UUID

from fastapi import FastAPI, Query, Request

from cc_engine.config import Settings
from cc_engine.db.conn import tx
from cc_engine.domain import task_query
from cc_engine.domain.stages import FLOW_ORDER

Repeated = Annotated[list[str] | None, Query()]


def register(app: FastAPI, cfg: Settings, api: str) -> None:
    from cc_engine.api import app as base

    def ids(field: str, values: list[str] | None) -> list[str]:
        try:
            return [str(UUID(v)) for v in values or [] if field == "project_id" or v != "none"]
        except ValueError:
            raise base._bad(f"{field} 格式錯誤，請提供有效的 UUID。") from None

    @app.get(f"{api}/tasks")
    def tasks(request: Request, project_id: Repeated = None, state: Repeated = None, priority: Repeated = None,
              agent_id: Repeated = None, milestone_id: Repeated = None, q: str | None = None, sort: str = "-updated_at",
              group_by: str | None = None, limit: str = "50", cursor: str | None = None) -> dict[str, Any]:
        with tx(cfg.db_dsn) as conn:
            conn.execute("set transaction isolation level repeatable read, read only")
            user = base._user(conn, request)
            if any(s not in FLOW_ORDER for s in state or []):
                raise base._bad("state 包含未知的任務狀態。")
            if any(p not in ("0", "1", "2", "3", "4") for p in priority or []):
                raise base._bad("priority 必須是 0 到 4 的整數。")
            if not re.fullmatch("[0-9]{1,3}", limit) or not 1 <= int(limit) <= 200:
                raise base._bad("limit 必須是 1 到 200 的整數。")
            if cursor is not None and not re.fullmatch("p[1-9][0-9]{0,17}", cursor):
                raise base._bad("cursor 格式錯誤，請使用上一頁的 next_cursor。")
            if q is not None and (not 1 <= len(q) <= 100 or "\x00" in q):
                raise base._bad("q 必須是 1 到 100 字的有效文字。")
            if sort.removeprefix("-") not in ("updated_at", "created_at", "priority", "state"):
                raise base._bad("sort 排序欄位無效。")
            if group_by not in (None, "project", "agent", "state", "priority", "milestone"):
                raise base._bad("group_by 分組欄位無效。")
            filters = dict(user_id=user["id"], projects=ids("project_id", project_id), states=state or [],
                           priorities=[int(p) for p in priority or []], q=q, agents=ids("agent_id", agent_id),
                           milestones=ids("milestone_id", milestone_id), no_agent="none" in (agent_id or []),
                           no_milestone="none" in (milestone_id or []))
            result = task_query.page(conn, filters, sort, group_by, int(limit), int(cursor[1:]) if cursor else 0)
            result["items"] = base._task_extras(conn, result["items"])
            return result
