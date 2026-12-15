"""Workplan DAG invariants: every catalog case has exactly one ticket with Given/When/Then, owner, reviewer != agent,
dependencies exist and are acyclic, reviewers never review their own workstream."""
import json
import sys
from pathlib import Path

CC = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(CC / "tools" / "workplan"))
import gen  # noqa: E402


def test_every_case_has_one_complete_ticket():
    tickets = gen.build()
    cases = [t for t in tickets if t["kind"] == "acceptance"]
    assert sorted(t["case_ids"][0] for t in cases) == sorted(c["case_id"] for c in gen.CATALOG)
    for t in cases:
        assert t["given"] and t["when"] and t["then"] and t["agent"] and t["reviewer"] and t["scope"] and t["requirement_ids"]
        assert t["agent"] != t["reviewer"]


def test_acyclic_and_deps_exist():
    gen.check_acyclic(gen.build())


def test_cycle_detected():
    import pytest
    bad = [{"task_id": "A", "depends_on": ["B"]}, {"task_id": "B", "depends_on": ["A"]}]
    with pytest.raises(ValueError):
        gen.check_acyclic(bad)


def test_reviewer_is_cross_provider():
    for ws, (agent, reviewer, _) in gen.WS.items():
        assert agent.split("-")[0] != reviewer.split("-")[0], ws


def test_committed_workplan_is_up_to_date():
    committed = json.loads((CC / "workplan" / "tickets.json").read_text())["tickets"]
    assert committed == gen.build()
