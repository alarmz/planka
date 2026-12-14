"""ADR-0018 §5 (F-S4-W6-02, SPEC §6.2): a review of a GitLab-bound task must carry the review schema
{candidate_sha, verdict, findings:[severity, path, line, reason, test_gap], evidence_refs}."""
from __future__ import annotations

import pytest
from cc_engine.domain.gitlab_flow import review_schema_errors

SHA = "a" * 40
GOOD = {"severity": "major", "path": "work/a.md", "line": 3, "reason": "no test", "test_gap": True}


@pytest.mark.parametrize(("body", "ok"), [
    ({"verdict": "accept", "candidate_sha": SHA, "findings": []}, True),
    ({"verdict": "changes_requested", "candidate_sha": SHA, "findings": [GOOD]}, True),
    ({"verdict": "changes_requested", "candidate_sha": SHA, "findings": [{**GOOD, "line": None}]}, True),   # file-level finding
    ({"verdict": "changes_requested", "candidate_sha": SHA, "findings": []}, False),     # changes requested without a reason
    ({"verdict": "changes_requested", "candidate_sha": SHA, "findings": [{"severity": "major", "title": "missing test"}]}, False),
    ({"verdict": "changes_requested", "candidate_sha": SHA, "findings": [{**GOOD, "severity": "urgent"}]}, False),
    ({"verdict": "changes_requested", "candidate_sha": SHA, "findings": [{**GOOD, "line": -1}]}, False),
    ({"verdict": "changes_requested", "candidate_sha": SHA, "findings": [{**GOOD, "path": "../x"}]}, False),
    ({"verdict": "changes_requested", "candidate_sha": SHA, "findings": [{**GOOD, "test_gap": "yes"}]}, False),
    ({"verdict": "accept", "candidate_sha": SHA, "findings": [], "evidence_refs": ["run:1"]}, True),
    ({"verdict": "accept", "candidate_sha": SHA, "findings": [], "evidence_refs": "run:1"}, False),
    ({"verdict": "accept", "findings": []}, False),                                       # not bound to a candidate
])
def test_review_schema(body: dict[str, object], ok: bool) -> None:
    assert (review_schema_errors(body) == []) is ok, review_schema_errors(body)
