"""RED: cc_engine.domain.state_machine (W1, ADR-0010 §6). Pins the full allowed transition set of SPEC §5.

The set below is the reviewed draft: SPEC §5 diagram + its table (cancel/recovery/attention/failed paths) + ADR-0010 §3
(WAIT_APPROVAL -> HOLD) + ADR-0013 §2 (stage cancel). Changing it requires an ADR update, never an edit to make an implementation pass."""
from __future__ import annotations

import itertools
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
STATES = json.loads((ROOT / "contracts/schemas/common.schema.json").read_text())["$defs"]["taskState"]["enum"]

DIAGRAM = {
    ("DRAFT", "WAIT_APPROVAL"), ("WAIT_APPROVAL", "BLOCKED"), ("WAIT_APPROVAL", "READY"), ("BLOCKED", "READY"),
    ("READY", "LEASED"), ("LEASED", "RUNNING"), ("RUNNING", "REVIEW_QUEUED"), ("REVIEW_QUEUED", "REVIEWING"),
    ("REVIEWING", "READY"), ("REVIEWING", "VALIDATION_QUEUED"), ("VALIDATION_QUEUED", "VALIDATING"), ("VALIDATING", "READY"),
    ("VALIDATING", "MERGE_PENDING"), ("MERGE_PENDING", "DONE"), ("READY", "HOLD"), ("HOLD", "READY"),
    ("RUNNING", "CANCEL_REQUESTED"), ("CANCEL_REQUESTED", "CANCELED"), ("RUNNING", "RECOVERY_PENDING"),
    ("RECOVERY_PENDING", "READY"), ("RECOVERY_PENDING", "NEEDS_ATTENTION"),
}
TABLE = {
    ("LEASED", "RECOVERY_PENDING"),            # no ACK before timeout
    ("LEASED", "CANCEL_REQUESTED"),
    ("REVIEWING", "RECOVERY_PENDING"), ("VALIDATING", "RECOVERY_PENDING"),  # stop / lost contact in any execution stage
    ("RUNNING", "READY"),                      # attempt failed, retry budget left, no unknown side effect
    ("RUNNING", "NEEDS_ATTENTION"), ("REVIEWING", "NEEDS_ATTENTION"), ("VALIDATING", "NEEDS_ATTENTION"),  # auth / budget exhausted
    ("VALIDATING", "FAILED"),                  # final validation failed
    ("CANCEL_REQUESTED", "NEEDS_ATTENTION"),   # cannot confirm the process tree stopped
    ("MERGE_PENDING", "VALIDATION_QUEUED"),    # target ref moved: new candidate must be re-validated
    ("MERGE_PENDING", "NEEDS_ATTENTION"),
    ("READY", "BLOCKED"),                      # prerequisite added before dispatch
    ("NEEDS_ATTENTION", "READY"),              # explicit human retry/replan only
    ("NEEDS_ATTENTION", "CANCELED"),
    *((s, "CANCELED") for s in ("DRAFT", "WAIT_APPROVAL", "BLOCKED", "READY", "HOLD")),  # cancel before any execution
}
ADR_0010 = {("WAIT_APPROVAL", "HOLD")}
# ADR-0013 §2: SPEC §1/§4/§5 require stopping work in every execution stage (the diagram is only the main path)
ADR_0013 = {
    ("REVIEWING", "CANCEL_REQUESTED"), ("VALIDATING", "CANCEL_REQUESTED"),       # a review/validation process is running
    ("REVIEW_QUEUED", "CANCELED"), ("VALIDATION_QUEUED", "CANCELED"),           # nothing runs: cancel at once
    ("MERGE_PENDING", "CANCELED"),                                              # not merged yet; the merge approval is canceled
}
# ADR-0015 §9 (internal review E4, SPEC §5.2 "review/validation stage 各最多 2 次 infra retry"): an infra failure or a lost lease
# in a review/validation stage goes back to that stage's queue, never to dev
ADR_0015 = {
    ("REVIEWING", "REVIEW_QUEUED"), ("VALIDATING", "VALIDATION_QUEUED"),
    ("RECOVERY_PENDING", "REVIEW_QUEUED"), ("RECOVERY_PENDING", "VALIDATION_QUEUED"),
}
# ADR-0018 §6 (SPEC §5 table "MERGE_PENDING: approvals、review、test、CI、evidence 對準同一 candidate"; ACCEPTANCE G4-006
# "新 candidate 重審重驗"): when main moved, the rebuilt candidate goes back to REVIEW, not straight to validation
ADR_0018 = {("MERGE_PENDING", "REVIEW_QUEUED")}
EXPECTED = DIAGRAM | TABLE | ADR_0010 | ADR_0013 | ADR_0015 | ADR_0018


def sm():  # imported lazily so every test fails individually (RED) with ModuleNotFoundError until W1 lands
    from cc_engine.domain import state_machine
    return state_machine


def test_states_in_contract_are_the_known_eighteen():
    assert len(STATES) == 18 and {"DONE", "HOLD", "MERGE_PENDING"} <= set(STATES)


def test_allowed_set_is_exactly_the_reviewed_set():
    m = sm()
    assert set(m.ALLOWED) == EXPECTED, {"unexpected": sorted(set(m.ALLOWED) - EXPECTED), "missing": sorted(EXPECTED - set(m.ALLOWED))}


@pytest.mark.parametrize(("src", "dst"), sorted(EXPECTED))
def test_allowed_transition_passes(src, dst):
    sm().check(src, dst)


FORBIDDEN = sorted(set(itertools.product(STATES, STATES)) - EXPECTED)


@pytest.mark.parametrize(("src", "dst"), FORBIDDEN)
def test_forbidden_transition_raises(src, dst):
    m = sm()
    with pytest.raises(m.InvalidTransition):
        m.check(src, dst)


def test_only_merge_pending_reaches_done():
    assert {s for s, d in sm().ALLOWED if d == "DONE"} == {"MERGE_PENDING"}


@pytest.mark.parametrize("terminal", ["DONE", "CANCELED", "FAILED"])
def test_terminal_states_have_no_exit(terminal):
    assert not [d for s, d in sm().ALLOWED if s == terminal]


def test_unknown_state_is_rejected():
    m = sm()
    with pytest.raises(m.InvalidTransition):
        m.check("RUNNING", "SHIPPED")
