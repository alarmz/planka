"""Create a Planka board from the six-column template and bind it as a project (ADR-0022 §2.2, ADR-0024 step 3).
Interface fixed by docs/dev/P2-CONTRACT.md §3; body by package E3."""
from __future__ import annotations

from typing import Any

from cc_engine.config import Settings
from cc_engine.db.conn import Conn


def create_project(conn: Conn, cfg: Settings, *, name: str, key: str, owner_id: Any, operator_id: Any, actor: str, cid: str) -> Any:
    """Create board + project and return the project id. `key` makes it idempotent: the same key returns the same project
    and creates nothing. Grants owner/operator and applies the default grants (users.apply_default_grants)."""
    raise NotImplementedError("package E3")
