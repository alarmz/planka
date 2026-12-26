"""The task flow as people read it (ADR-0028 §2): the order of states, and the six stages a board or a report groups them by.

One source for PM-1 (sort=state), PM-3 (board columns) and PM-6 (time per stage). web/src/stages.ts mirrors it."""
from typing import Final

FLOW_ORDER: Final = (
    "DRAFT", "WAIT_APPROVAL", "HOLD", "BLOCKED", "READY", "LEASED", "RUNNING", "RECOVERY_PENDING", "REVIEW_QUEUED", "REVIEWING",
    "VALIDATION_QUEUED", "VALIDATING", "MERGE_PENDING", "DONE", "NEEDS_ATTENTION", "FAILED", "CANCEL_REQUESTED", "CANCELED",
)
STAGES: Final = (
    ("planning", "規劃", ("DRAFT", "WAIT_APPROVAL", "HOLD")),
    ("queued", "待開始", ("BLOCKED", "READY")),
    ("dev", "開發", ("LEASED", "RUNNING", "RECOVERY_PENDING")),
    ("check", "審查與驗證", ("REVIEW_QUEUED", "REVIEWING", "VALIDATION_QUEUED", "VALIDATING")),
    ("merge", "等待合併", ("MERGE_PENDING",)),
    ("done", "完成", ("DONE",)),
)
ALERT_STATES: Final = ("NEEDS_ATTENTION", "FAILED")       # not a stage: shown apart, never counted into a stage's time
HIDDEN_STATES: Final = ("CANCEL_REQUESTED", "CANCELED")   # not on the board
STAGE_OF: Final = {state: key for key, _label, states in STAGES for state in states}
