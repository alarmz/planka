"""Load the isolated-stack env file (ADR-0010 §1). Never print values."""
from __future__ import annotations

import os
import re
from pathlib import Path

CC_ROOT = Path(__file__).resolve().parents[2]


class StackNotUp(AssertionError):
    """The S1 stack/env is missing. In RED this is the expected failure (a FAIL, not a skip)."""


def load(stage: str = "S1") -> dict[str, str]:
    f = Path(os.environ.get("CC_ENV_FILE", CC_ROOT / ".state" / f"{stage.lower()}.env"))
    if not f.exists():
        raise StackNotUp(f"{f.name} not found: S1 stack not provisioned (scripts/env-up.sh with CC_STAGE={stage})")
    env = dict(line.split("=", 1) for line in f.read_text().splitlines() if "=" in line and not line.startswith("#"))
    stack = env.get("CC_STACK_NAME", "")
    if not re.fullmatch(r"ccs[0-9][a-z0-9]*", stack):
        raise AssertionError(f"refusing non-test stack name {stack!r}")
    return env
