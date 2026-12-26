"""Planning agents: project proposals and AI-drafted spec revisions (ADR-0022).
Interface fixed by docs/dev/P2-CONTRACT.md §3; body by package E3."""
from __future__ import annotations

from typing import Any

from cc_engine.db.conn import Conn


def request_spec_draft(conn: Conn, *, project_id: Any, user: dict[str, Any], note: str, cid: str) -> Any:
    """Queue a planning attempt that drafts a new spec revision for an existing project (entry B); returns the request id."""
    raise NotImplementedError("package E3")
