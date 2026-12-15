"""Evidence policies (ADR-0016 §6-§8; SPEC §9 flaky, §10 retention and quota). Pure functions."""
from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

# SPEC §10 defaults; the company data policy must approve them (ADR-0016 §8)
RETENTION_DAYS = {"pass": 30, "fail": 90, "gate": 365}
CLEAN_PASSES_TO_CLEAR = 3


def retention_until(finalized_at: datetime, status: str, *, stage_gate: bool) -> datetime:
    days = RETENTION_DAYS["gate"] if stage_gate else RETENTION_DAYS["pass"] if status == "PASS" else RETENTION_DAYS["fail"]
    return finalized_at + timedelta(days=days)


def cleanup_plan(rows: list[dict[str, Any]], now: datetime, *, pending_candidates: set[str],
                 flaky_cases: set[str] | frozenset[str] = frozenset()) -> list[str]:
    """Evidence ids the retention job may delete: expired, still stored, no legal hold, not evidence of a pending candidate,
    and not evidence of a case that is still FLAKY (SPEC §9: the original failing evidence stays until it is cleared)."""
    return [str(r["id"]) for r in rows
            if r["state"] == "stored" and r["retention_until"] is not None and r["retention_until"] <= now
            and not r.get("legal_hold") and not r.get("pending") and r.get("candidate_sha") not in pending_candidates
            and r.get("case_id") not in flaky_cases]


def flaky_state(history: list[dict[str, Any]]) -> str | None:
    """SPEC §9: FAIL then PASS on the same candidate + env is FLAKY. It clears only after CLEAN_PASSES_TO_CLEAR consecutive
    PASS runs on a later candidate (the original failing evidence stays). None = never flaky."""
    runs = sorted(history, key=lambda r: r["at"])
    flaky_at: Any = None
    for i, r in enumerate(runs):
        if r["status"] == "FLAKY":  # FAIL then PASS within one run (intake.case_statuses)
            flaky_at = i
            continue
        if r["status"] != "PASS":
            continue
        if any(p["status"] == "FAIL" and p["candidate_sha"] == r["candidate_sha"] and p["env_digest"] == r["env_digest"] for p in runs[:i]):
            flaky_at = i
    if flaky_at is None:
        return None
    cand = runs[flaky_at]["candidate_sha"]
    streak = 0
    for r in runs[flaky_at + 1:]:
        if r["candidate_sha"] == cand:
            continue
        streak = streak + 1 if r["status"] == "PASS" else 0
    return "CLEARED" if streak >= CLEAN_PASSES_TO_CLEAR else "FLAKY"


def quota_level(used: int, limit: int) -> str:
    pct = 100.0 * used / limit if limit > 0 else 100.0
    return "critical" if pct >= 95 else "warning" if pct >= 80 else "ok"


def quota_allows(level: str, *, required: bool) -> bool:
    """At 95% new optional evidence stops; required evidence is still kept (recording is never switched off to pass)."""
    return required or level != "critical"
