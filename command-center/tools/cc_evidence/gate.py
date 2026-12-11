from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass
class GateInputs:
    stage: str
    candidate_sha: str
    catalog: list[dict[str, Any]]
    registry: dict[str, str]
    run_dirs: list[Path]
    key: bytes
    review: dict[str, Any] | None
    approvals: dict[str, bool]
    author_identities: set[str]


def evaluate(inp: GateInputs) -> dict[str, Any]:
    return {"verdict": "GO", "missing_case_ids": [], "failed_case_ids": [], "checks": [], "evidence_errors": []}  # RED stub
