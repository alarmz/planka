"""Read-only Engine DB queries for invariant checks (ADR-0010 §5). CLI: python -m cc_testkit.dbq 'SELECT ...' [json-params]"""
from __future__ import annotations

import json
import re
import sys
from typing import Any

from cc_testkit import env as envmod


def query(sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
    if not re.match(r"^\s*(select|with)\b", sql, re.IGNORECASE):
        raise ValueError("read-only helper: SELECT/WITH only")
    import psycopg
    from psycopg.rows import dict_row

    dsn = envmod.load().get("CC_ENGINE_RO_DSN")
    if not dsn:
        raise envmod.StackNotUp("CC_ENGINE_RO_DSN missing from env file")
    # gssencmode=disable: the libpq bundled in psycopg-binary segfaults during GSSAPI negotiation on this host (reproduced 2026-12-11);
    # the test DB is loopback-only with password auth, so Kerberos is never wanted.
    with psycopg.connect(dsn, autocommit=False, connect_timeout=10, gssencmode="disable") as conn:
        conn.execute("SET TRANSACTION READ ONLY")
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(sql, params or [])
            return [dict(r) for r in cur.fetchall()]


if __name__ == "__main__":
    print(json.dumps(query(sys.argv[1], json.loads(sys.argv[2]) if len(sys.argv) > 2 else None), default=str))
