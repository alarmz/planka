import pytest
from cc_engine.domain import planning


def document():
    return {"name": "Demo", "content_markdown": "# Draft", "proposal": {"tasks": [
        {"key": k, "title": k, "priority": 1, "capability": "dev", "requirement_ids": ["R1"], "depends_on": deps}
        for k, deps in [("a", []), ("b", ["a"])]
    ]}}


@pytest.mark.parametrize("problem", ["cycle", "shape", "scope", "parent"])
def test_validation(problem):  # G7-R2/R3
    doc = document()
    assert planning.problem(doc) is None
    task = doc["proposal"]["tasks"][0]
    task.update({"cycle": {"depends_on": ["b"]}, "shape": {"extra": True}, "scope": {"capability": "plan"}, "parent": {"parent": "b"}}[problem])
    assert planning.problem(doc)


def test_reject_before_save():  # G7-R11
    doc = document()
    doc["proposal"]["tasks"][1]["title"] = "glpat-" + "x" * 24
    assert planning.problem(doc) == "secret_detected"


def test_unknown_empty_parent():  # G7-R3
    doc = document()
    doc["proposal"]["tasks"][0]["parent"] = ""
    assert planning.problem(doc)


def test_failed_attempt_cannot_save_even_a_valid_document():  # G7-R3
    from unittest.mock import Mock

    db = Mock()
    db.execute.return_value.fetchone.side_effect = [{"id": "p", "failures": 0, "project_id": None}, None]
    att = {"id": "a", "agent_id": "agent", "proposal_id": "p", "stop_reason": None}
    body = {"findings": [document()], "failure_class": "evidence_missing", "exit_code": 0}
    assert planning.complete(db, att, body, "c")["attempt_state"] == "failed"
