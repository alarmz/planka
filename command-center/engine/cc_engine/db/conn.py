"""PostgreSQL connections (psycopg 3). One short transaction per unit of work; no network calls inside a DB lock."""
from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

import psycopg
from psycopg.rows import dict_row

Conn = psycopg.Connection[dict[str, Any]]


def connect(dsn: str) -> Conn:
    # gssencmode=disable: the libpq bundled with psycopg-binary crashes during GSSAPI negotiation on this host;
    # the Engine DB is reached over the compose network / loopback only and uses password auth.
    return psycopg.connect(dsn, row_factory=dict_row, gssencmode="disable", connect_timeout=5)


@contextmanager
def tx(dsn: str) -> Iterator[Conn]:
    """One transaction: commit on success, rollback on any exception."""
    with connect(dsn) as conn, conn.transaction():
        yield conn


def must[T](v: T | None) -> T:
    """Narrow a row that the statement guarantees (INSERT ... RETURNING, locked lookups); a None here is a bug."""
    if v is None:
        raise RuntimeError("expected a row")
    return v
