"""Assignment eligibility and pin-wait timing (ADR-0021)."""
from __future__ import annotations

import pytest
from cc_engine.domain import fleet


@pytest.mark.parametrize(
    ("changes", "reasons"),
    [
        ({}, []),
        ({"project_ids": ["other"]}, ["此 agent 無權接手此專案。"]),
        ({"capabilities": ["review"]}, ["此 agent 不具備任務所需的能力：dev。"]),
        ({"state": "disabled"}, ["此 agent 已停用。"]),
        ({"state": "draining"}, ["此 agent 正在排空。"]),
        ({"state": "offline"}, []),
        ({"state": "busy"}, []),
        ({"state": "quarantined"}, []),
        ({"state": "auth_required"}, []),
        (
            {"project_ids": [], "capabilities": [], "state": "disabled"},
            ["此 agent 無權接手此專案。", "此 agent 不具備任務所需的能力：dev。", "此 agent 已停用。"],
        ),
    ],
)
def test_assignment_eligibility_accumulates_reasons(changes, reasons):
    task = {"project_id": "project", "capability": "dev"}
    agent = {"project_ids": ["project"], "capabilities": ["dev", "review"], "state": "idle", **changes}
    assert fleet.assignment_reasons(task, agent) == reasons


def test_unknown_agent_cannot_be_assigned():
    assert fleet.assignment_reasons({"project_id": "project", "capability": "dev"}, None) == ["找不到指定的 agent。"]


@pytest.mark.parametrize(
    ("blocked", "waited_s", "status"),
    [
        (False, None, "clear"),
        (False, 901, "clear"),
        (True, None, "waiting"),
        (True, 899.9, "waiting"),
        (True, 900, "due"),
        (True, 901, "due"),
    ],
)
def test_pin_wait_threshold_applies_to_the_current_outage(blocked, waited_s, status):
    assert fleet.pin_wait_status(blocked, waited_s, 900) == status
