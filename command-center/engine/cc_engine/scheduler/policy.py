"""S2 scheduling and retry policy (ADR-0011 §5, §7; SPEC §5, §5.2) as pure functions. No I/O, no clock reads."""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Final

AGING_S: Final = 300                       # one priority level per 5 minutes of waiting (aging, no starvation)
BACKOFF_STEPS_S: Final = (30, 120, 300)    # SPEC §5.2 transient / 429 / 5xx
MAX_JITTER: Final = 0.10
WAIT_REASONS: Final = frozenset({"capability_unavailable", "pinned_agent_unavailable", "project_concurrency_limit", "retry_backoff",
                                 "no_idle_agent"})

_BACKOFF: Final = frozenset({"provider_429", "transient_network", "provider_5xx"})
_RERUN: Final = frozenset({"no_progress", "lease_lost"})   # retried at once, but only after the old process is confirmed stopped
_ISOLATE: Final = frozenset({"auth_required", "permission_denied", "quota_exhausted"})


def effective_priority(priority: int, waited_s: float) -> int:
    """Lower is more urgent. Waiting lowers the number by one level per AGING_S, never below 0."""
    return max(0, priority - max(0, math.floor(waited_s / AGING_S)))


def backoff_s(n: int, retry_after_s: float | None, jitter: float) -> float:
    """Backoff before retry n (1-based): the n-th step (capped), or the provider's Retry-After when longer, times (1 + jitter)."""
    if n < 1:
        raise ValueError("attempt number starts at 1")
    if not 0.0 <= jitter <= MAX_JITTER:
        raise ValueError("jitter must be within 0..10 %")
    base = float(BACKOFF_STEPS_S[min(n, len(BACKOFF_STEPS_S)) - 1])
    return max(base, float(retry_after_s or 0)) * (1.0 + jitter)


@dataclass(frozen=True)
class Decision:
    task_state: str             # READY (retry) or NEEDS_ATTENTION
    agent_state: str | None     # identity isolation, if any
    backoff: bool               # READY only after a backoff
    attention: str | None       # attention kind to raise, if any


def retry_decision(failure_class: str | None, attempts_used: int, budget: int) -> Decision:
    """What happens to a task after a failed dev attempt. Unknown classes fail closed (human decides)."""
    fc = failure_class or "unknown_side_effect"
    if fc in _ISOLATE:
        return Decision("NEEDS_ATTENTION", "auth_required", False, "auth_required")
    if fc in _BACKOFF or fc in _RERUN:
        if attempts_used >= budget:
            return Decision("NEEDS_ATTENTION", None, False, "retry_budget_exhausted")
        return Decision("READY", None, fc in _BACKOFF, None)
    return Decision("NEEDS_ATTENTION", None, False, None)
