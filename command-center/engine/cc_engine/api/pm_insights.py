"""Routes of PM-6 (GET /insights). Owned by the PM-6 work order (docs/dev/PM-CONTRACT.md §2).

GET /insights?project_id=…(repeatable)&days=7|30|90 -> numbers of domain/insights.py over the caller's visible projects.
A project id without a grant reads exactly like one that does not exist (it simply adds nothing); `days` outside 7/30/90 is 400."""
from typing import Annotated, Any

from fastapi import FastAPI, Query, Request

from cc_engine.config import Settings
from cc_engine.db.conn import tx


def register(app: FastAPI, cfg: Settings, api: str) -> None:
    from cc_engine.api import app as base
    from cc_engine.domain import insights

    @app.get(f"{api}/insights")
    def get_insights(request: Request, project_id: Annotated[list[str] | None, Query()] = None, days: str | None = None) -> dict[str, Any]:
        with tx(cfg.db_dsn) as conn:
            # one snapshot for the whole report: a grant revoked or a row committed mid-report never mixes in (PM-R6 待確認 2)
            conn.execute("set transaction isolation level repeatable read, read only")
            u = base._user(conn, request)
            n = insights.parse_days(days)
            pids = [base._valid_uuid(p, "project_id") for p in project_id or []]
            return insights.compute(conn, u["id"], pids or None, n)
