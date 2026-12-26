"""Test fixtures that need a row at a chosen time (ADR-0028 §7, §8): direct writes to the TEST stack's Engine DB.

Time-based numbers (stage durations, waiting times, health thresholds) read wall-clock columns the test clock does not move
(outbox.created_at, approvals.created_at ...), so a test back-dates the rows it just created. Never used by product code;
refuses any stack whose name is not a test stack."""
from __future__ import annotations

import re
import subprocess

from cc_testkit import env as envmod

_NAME = re.compile(r"^[a-z_][a-z0-9_]*$")


def execute(sql: str, **params: str) -> list[str]:
    """Run `sql` as the DB superuser; `:'name'` in the SQL is replaced by the quoted value of params[name]. Returns output lines."""
    stack = envmod.load().get("CC_STACK_NAME", "")
    if not re.fullmatch(r"ccs[0-9a-z-]*", stack):
        raise envmod.StackNotUp(f"refusing to write to a non-test stack: {stack!r}")
    args = ["docker", "exec", "-i", f"{stack}-engine-db-1", "psql", "-U", "postgres", "-d", "cc_engine", "-v", "ON_ERROR_STOP=1", "-At", "-q"]
    for k, v in params.items():
        if not _NAME.match(k):
            raise ValueError(f"bad parameter name: {k}")
        args += ["-v", f"{k}={v}"]
    done = subprocess.run(args, input=sql, capture_output=True, text=True, timeout=30, check=False)  # noqa: S603
    if done.returncode != 0:
        raise RuntimeError(f"dbw failed: {done.stderr.strip()[:500]}")
    return [line for line in done.stdout.splitlines() if line]
