"""Task state machine (SPEC §5, ADR-0010 §3). The single source of allowed transitions.

Every state change in the Engine goes through `check()` inside the domain transition service
(cc_engine.domain.service); UI, CLI, webhook and scheduler have no bypass.
"""
from __future__ import annotations

from typing import Final

STATES: Final = frozenset({
    "DRAFT", "WAIT_APPROVAL", "BLOCKED", "READY", "LEASED", "RUNNING", "REVIEW_QUEUED", "REVIEWING",
    "VALIDATION_QUEUED", "VALIDATING", "MERGE_PENDING", "DONE", "HOLD", "CANCEL_REQUESTED", "CANCELED",
    "RECOVERY_PENDING", "NEEDS_ATTENTION", "FAILED",
})

# SPEC §5 diagram (main path)
_DIAGRAM: Final = {
    ("DRAFT", "WAIT_APPROVAL"), ("WAIT_APPROVAL", "BLOCKED"), ("WAIT_APPROVAL", "READY"), ("BLOCKED", "READY"),
    ("READY", "LEASED"), ("LEASED", "RUNNING"), ("RUNNING", "REVIEW_QUEUED"), ("REVIEW_QUEUED", "REVIEWING"),
    ("REVIEWING", "READY"), ("REVIEWING", "VALIDATION_QUEUED"), ("VALIDATION_QUEUED", "VALIDATING"), ("VALIDATING", "READY"),
    ("VALIDATING", "MERGE_PENDING"), ("MERGE_PENDING", "DONE"), ("READY", "HOLD"), ("HOLD", "READY"),
    ("RUNNING", "CANCEL_REQUESTED"), ("CANCEL_REQUESTED", "CANCELED"), ("RUNNING", "RECOVERY_PENDING"),
    ("RECOVERY_PENDING", "READY"), ("RECOVERY_PENDING", "NEEDS_ATTENTION"),
}
# SPEC §5 table (cancel / recovery / attention / failed paths)
_TABLE: Final = {
    ("LEASED", "RECOVERY_PENDING"), ("LEASED", "CANCEL_REQUESTED"),
    ("REVIEWING", "RECOVERY_PENDING"), ("VALIDATING", "RECOVERY_PENDING"),
    ("RUNNING", "READY"),
    ("RUNNING", "NEEDS_ATTENTION"), ("REVIEWING", "NEEDS_ATTENTION"), ("VALIDATING", "NEEDS_ATTENTION"),
    ("VALIDATING", "FAILED"),
    ("CANCEL_REQUESTED", "NEEDS_ATTENTION"),
    ("MERGE_PENDING", "VALIDATION_QUEUED"), ("MERGE_PENDING", "NEEDS_ATTENTION"),
    ("READY", "BLOCKED"),
    ("NEEDS_ATTENTION", "READY"), ("NEEDS_ATTENTION", "CANCELED"),
    ("DRAFT", "CANCELED"), ("WAIT_APPROVAL", "CANCELED"), ("BLOCKED", "CANCELED"), ("READY", "CANCELED"), ("HOLD", "CANCELED"),
}
# ADR-0010 §3 (Q-S1-01): approved but not yet released
_ADR_0010: Final = {("WAIT_APPROVAL", "HOLD")}
# ADR-0013 §2: SPEC §1/§4/§5 — work can be stopped in every execution stage, not only in dev (the diagram is the main path)
_ADR_0013: Final = {
    ("REVIEWING", "CANCEL_REQUESTED"), ("VALIDATING", "CANCEL_REQUESTED"),
    ("REVIEW_QUEUED", "CANCELED"), ("VALIDATION_QUEUED", "CANCELED"), ("MERGE_PENDING", "CANCELED"),
}

# ADR-0015 §9: a review/validation infra failure or lost lease goes back to that stage's queue (SPEC §5.2), never to dev
_ADR_0015: Final = {
    ("REVIEWING", "REVIEW_QUEUED"), ("VALIDATING", "VALIDATION_QUEUED"),
    ("RECOVERY_PENDING", "REVIEW_QUEUED"), ("RECOVERY_PENDING", "VALIDATION_QUEUED"),
}

# ADR-0018 §6: SPEC §5 table (MERGE_PENDING: review、test、CI 對準同一 candidate) + G4-006 (新 candidate 重審重驗) — after a target
# race the rebuilt candidate is reviewed again before it is validated again
_ADR_0018: Final = {("MERGE_PENDING", "REVIEW_QUEUED")}

ALLOWED: Final[frozenset[tuple[str, str]]] = frozenset(_DIAGRAM | _TABLE | _ADR_0010 | _ADR_0013 | _ADR_0015 | _ADR_0018)
TERMINAL: Final = frozenset({"DONE", "CANCELED", "FAILED"})


class InvalidTransition(ValueError):
    """Transition not in ALLOWED (HTTP 422 at the API boundary)."""

    def __init__(self, from_state: str, to_state: str) -> None:
        super().__init__(f"invalid transition {from_state} -> {to_state}")
        self.from_state, self.to_state = from_state, to_state


def check(from_state: str, to_state: str) -> None:
    if (from_state, to_state) not in ALLOWED:
        raise InvalidTransition(from_state, to_state)
