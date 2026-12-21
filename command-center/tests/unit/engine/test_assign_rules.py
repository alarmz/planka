"""Assignment eligibility and pin-wait timing (ADR-0021)."""
from __future__ import annotations

from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock

import pytest
from cc_engine.domain import fleet


@pytest.mark.parametrize(
    ("changes", "reasons"),
    [
        ({}, []),
        ({"project_ids": ["other"]}, ["找不到指定的 agent。"]),
        ({"capabilities": ["review"]}, ["此 agent 不具備任務所需的能力：dev。"]),
        ({"state": "disabled"}, ["此 agent 已停用。"]),
        ({"capabilities": [], "state": "disabled"}, ["此 agent 不具備任務所需的能力：dev。", "此 agent 已停用。"]),
        ({"state": "draining"}, ["此 agent 正在排空。"]),
        ({"state": "offline"}, []),
        ({"state": "busy"}, []),
        ({"state": "quarantined"}, []),
        ({"state": "auth_required"}, []),
        (
            {"project_ids": [], "capabilities": [], "state": "disabled"},
            ["找不到指定的 agent。"],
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


def test_lease_blocks_dispatch_but_does_not_make_pin_unavailable():
    assert "engine.leases" in fleet.AGENT_CAN_CLAIM
    assert "engine.leases" not in fleet.PINNED_AVAILABLE
    assert "engine.agent_projects" in fleet.PINNED_AVAILABLE
    assert "heartbeat_at" in fleet.PINNED_AVAILABLE
    assert "capabilities" in fleet.PINNED_AVAILABLE


def test_pin_wait_uses_task_timestamp_without_audit_history(monkeypatch):
    monkeypatch.setattr(fleet, "PIN_WAIT_S", 900)
    now = datetime(2026, 1, 1, tzinfo=UTC)
    task = dict(id="task", project_id="project", ready_at=now, observed_at=now + timedelta(seconds=900),
                pin_wait_since=now, blocked=True, warned=False)
    conn = MagicMock()
    conn.execute.return_value.fetchall.side_effect = [[task], []]
    conn.execute.return_value.fetchone.return_value = None
    assert fleet.pin_wait_due(conn) == 1
    queries = [call.args[0] for call in conn.execute.call_args_list]
    assert not any("from engine.audit" in sql for sql in queries)
    assert any("insert into engine.attentions" in sql for sql in queries)


@pytest.mark.parametrize("offset", [None, -1, 1])
def test_pin_wait_starts_on_first_observation_new_ready_or_clock_reset(offset):
    now = datetime(2026, 1, 1, tzinfo=UTC)
    since = None if offset is None else now + timedelta(seconds=offset)
    task = dict(id="task", project_id="project", ready_at=now, observed_at=now,
                pin_wait_since=since, blocked=True, warned=False)
    conn = MagicMock()
    conn.execute.return_value.fetchall.side_effect = [[task], []]
    assert fleet.pin_wait_due(conn) == 0
    assert any("set pin_wait_since" in call.args[0] and call.args[1] == [now, "task"]
               for call in conn.execute.call_args_list)


@pytest.mark.parametrize("waited", [False, True])
def test_clear_only_audits_an_existing_wait(waited):
    conn = MagicMock()
    conn.execute.return_value.fetchone.return_value = {"id": "task"} if waited else None
    fleet.clear_pin_wait(conn, "task", "operator", "changed", None)
    queries = [call.args[0] for call in conn.execute.call_args_list]
    assert sum("insert into engine.audit" in sql for sql in queries) == int(waited)
    assert sum("update engine.attentions" in sql for sql in queries) == int(waited)
