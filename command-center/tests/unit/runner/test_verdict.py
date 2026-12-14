"""ADR-0012 §5: the runner lifts a structured stage verdict out of the provider stream into the event data and the finish body.
TDD RED for S3."""
from __future__ import annotations

import json

import pytest

CTX = {"attempt_id": "00000000-0000-4000-8000-000000000001", "epoch": 1, "seq": 3, "raw_ref": "raw:x:3", "at": "2026-12-12T00:00:00Z"}


def nz():
    from cc_runner import normalize
    return normalize


def claude_msg(text: str) -> str:
    return json.dumps({"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": text}]}})


def codex_msg(text: str) -> str:
    return json.dumps({"type": "item.completed", "item": {"id": "item_1", "type": "agent_message", "text": text}})


@pytest.mark.parametrize(("dialect", "mk"), [("claude", claude_msg), ("codex", codex_msg)])
@pytest.mark.parametrize("verdict", ["accept", "changes_requested", "pass", "fail"])
def test_verdict_message_carries_verdict(dialect, mk, verdict):
    ev = nz().normalize_line(dialect, mk(json.dumps({"cc_verdict": verdict, "findings": [{"severity": "major", "title": "t"}]})), CTX)
    assert ev["kind"] == "message"
    assert ev["data"]["verdict"] == verdict
    assert ev["data"]["findings"] == [{"severity": "major", "title": "t"}]


@pytest.mark.parametrize("text", ['{"cc_verdict": "maybe"}', '{"cc_verdict": 1}', "accept", '{"verdict": "accept"}', "{not json"])
def test_anything_else_is_not_a_verdict(text):
    ev = nz().normalize_line("claude", claude_msg(text), CTX)
    assert "verdict" not in (ev.get("data") or {})


def test_verdict_of_picks_the_last_structured_verdict():
    evs = [{"kind": "message", "data": {"verdict": "changes_requested", "findings": []}}, {"kind": "progress", "data": {}},
           {"kind": "message", "data": {"verdict": "accept", "findings": []}}]
    assert nz().verdict_of(evs) == {"verdict": "accept", "findings": [], "candidate_sha": None}
    assert nz().verdict_of([{"kind": "message", "data": {}}]) is None


# ------------------------------------------------------------------ ADR-0013 §1: the verdict names the candidate it checked
def test_verdict_carries_a_well_formed_candidate_sha():
    sha = "a" * 40
    ev = nz().normalize_line("claude", claude_msg(json.dumps({"cc_verdict": "accept", "findings": [], "candidate_sha": sha})), CTX)
    assert ev["data"]["candidate_sha"] == sha
    assert nz().verdict_of([ev]) == {"verdict": "accept", "findings": [], "candidate_sha": sha}


@pytest.mark.parametrize("bad", ["", "abc", "g" * 40, 123, None])
def test_malformed_candidate_sha_is_dropped(bad):
    ev = nz().normalize_line("claude", claude_msg(json.dumps({"cc_verdict": "accept", "candidate_sha": bad})), CTX)
    assert ev["data"]["verdict"] == "accept" and "candidate_sha" not in ev["data"]
    assert nz().verdict_of([ev])["candidate_sha"] is None


def test_review_findings_keep_the_spec_fields_when_present():
    """ADR-0018 §5 (SPEC §6.2 review schema): path, line, reason, test_gap and evidence_refs reach the Engine (redacted, bounded);
    a finding without them keeps the S3 shape {severity, title}."""
    f = {"severity": "major", "title": "missing test", "path": "work/a.md", "line": 3, "reason": "no test for the change", "test_gap": True}
    msg = {"cc_verdict": "changes_requested", "findings": [f, {"severity": "minor", "title": "nit"}], "evidence_refs": ["run:abc", 7]}
    ev = nz().normalize_line("codex", codex_msg(json.dumps(msg)), CTX)
    assert ev["data"]["findings"] == [f, {"severity": "minor", "title": "nit"}]
    assert ev["data"]["evidence_refs"] == ["run:abc"]
    bad = {"cc_verdict": "accept", "findings": [{"severity": "major", "title": "x", "line": "3", "test_gap": "yes", "path": 1}]}
    ev = nz().normalize_line("claude", claude_msg(json.dumps(bad)), CTX)
    assert ev["data"]["findings"] == [{"severity": "major", "title": "x"}], "wrongly typed fields are dropped, not coerced"
