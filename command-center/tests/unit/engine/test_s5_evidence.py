"""S5 evidence store and policies (ADR-0016 §2-§8, SPEC §3.5/§9/§10). Real files in tmp dirs, no mocks.
TDD RED: the cc_engine.evidence modules below do not exist before the GREEN phase; imports are lazy."""
from __future__ import annotations

import hashlib
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest


def store():
    from cc_engine.evidence import store as m
    return m


def pol():
    from cc_engine.evidence import policy as m
    return m


# ------------------------------------------------------------------ content-addressed store (§2)
def test_put_copies_by_sha256_and_is_idempotent(tmp_path: Path):
    src = tmp_path / "v.webm"
    src.write_bytes(b"\x1aE\xdf\xa3video")
    sha = hashlib.sha256(src.read_bytes()).hexdigest()
    p = store().put(tmp_path / "store", src, sha, src.stat().st_size)
    assert p == tmp_path / "store" / sha[:2] / sha and p.read_bytes() == src.read_bytes()
    assert store().put(tmp_path / "store", src, sha, src.stat().st_size) == p


@pytest.mark.parametrize("bad", ["hash", "size"])
def test_put_refuses_a_file_that_does_not_match_its_manifest(tmp_path: Path, bad: str):
    src = tmp_path / "x"
    src.write_bytes(b"abc")
    sha = hashlib.sha256(b"abc").hexdigest()
    with pytest.raises(ValueError):
        store().put(tmp_path / "s", src, "0" * 64 if bad == "hash" else sha, 3 if bad == "hash" else 4)
    assert not (tmp_path / "s").exists() or not any((tmp_path / "s").rglob("*0000*"))


def test_put_refuses_a_symlink_source(tmp_path: Path):
    (tmp_path / "real").write_bytes(b"abc")
    (tmp_path / "link").symlink_to(tmp_path / "real")
    with pytest.raises(ValueError):
        store().put(tmp_path / "s", tmp_path / "link", hashlib.sha256(b"abc").hexdigest(), 3)


@pytest.mark.parametrize("sha", ["../etc", "A" * 64, "0" * 63, ""])
def test_path_for_accepts_only_a_lowercase_sha256(tmp_path: Path, sha: str):
    with pytest.raises(ValueError):
        store().path_for(tmp_path, sha)


# ------------------------------------------------------------------ Range (§3: video streaming)
@pytest.mark.parametrize(("header", "want"), [(None, None), ("bytes=0-", (0, 99)), ("bytes=10-19", (10, 19)), ("bytes=-5", (95, 99)),
                                               ("bytes=90-500", (90, 99))])
def test_parse_range(header, want):
    assert store().parse_range(header, 100) == want


@pytest.mark.parametrize("header", ["bytes=100-", "bytes=5-1", "items=0-1", "bytes=0-1,4-5", "bytes=abc"])
def test_parse_range_refuses_unsatisfiable_or_multi_ranges(header):
    with pytest.raises(store().RangeNotSatisfiable):
        store().parse_range(header, 100)


# ------------------------------------------------------------------ download headers (§3, E5-008)
@pytest.mark.parametrize("etype", ["html_report", "trace", "report", "zip"])
def test_untrusted_reports_are_downloads_in_a_sandbox(etype):
    h = store().content_headers(etype, "r.bin")
    assert h["Content-Disposition"].startswith("attachment")
    assert "sandbox" in h["Content-Security-Policy"] and h["X-Content-Type-Options"] == "nosniff"
    assert h["Content-Type"] in ("application/octet-stream", "application/zip")


@pytest.mark.parametrize(("etype", "ctype"), [("video", "video/webm"), ("final_screenshot", "image/png"), ("checkpoint_screenshot", "image/png")])
def test_media_is_inline_but_still_sandboxed(etype, ctype):
    h = store().content_headers(etype, "x")
    assert h["Content-Type"] == ctype and h["Content-Disposition"].startswith("inline")
    assert "sandbox" in h["Content-Security-Policy"]


# ------------------------------------------------------------------ retention (§8, SPEC §10)
NOW = datetime(2026, 12, 14, tzinfo=UTC)


@pytest.mark.parametrize(("status", "gate", "days"), [("PASS", False, 30), ("FAIL", False, 90), ("FLAKY", False, 90), ("PASS", True, 365)])
def test_retention_defaults(status, gate, days):
    assert pol().retention_until(NOW, status, stage_gate=gate) == NOW + timedelta(days=days)


def test_cleanup_deletes_only_expired_evidence_without_hold_or_pending_candidate():
    rows = [{"id": "old", "retention_until": NOW - timedelta(days=1), "legal_hold": False, "candidate_sha": "c1", "state": "stored"},
            {"id": "held", "retention_until": NOW - timedelta(days=1), "legal_hold": True, "candidate_sha": "c1", "state": "stored"},
            {"id": "pending", "retention_until": NOW - timedelta(days=1), "legal_hold": False, "candidate_sha": "c2", "state": "stored"},
            {"id": "young", "retention_until": NOW + timedelta(days=1), "legal_hold": False, "candidate_sha": "c1", "state": "stored"},
            {"id": "gone", "retention_until": NOW - timedelta(days=9), "legal_hold": False, "candidate_sha": "c1", "state": "expired"}]
    assert pol().cleanup_plan(rows, NOW, pending_candidates={"c2"}) == ["old"]


# ------------------------------------------------------------------ FLAKY (§6, SPEC §9)
def run(status: str, cand: str = "c1", env: str = "e1", at: int = 0):
    return {"status": status, "candidate_sha": cand, "env_digest": env, "at": at}


def test_fail_then_pass_on_the_same_candidate_and_env_is_flaky():
    assert pol().flaky_state([run("FAIL", at=1), run("PASS", at=2)]) == "FLAKY"


def test_a_pass_on_another_env_or_candidate_is_not_flaky_by_itself():
    assert pol().flaky_state([run("FAIL", at=1), run("PASS", env="e2", at=2)]) is None
    assert pol().flaky_state([run("FAIL", at=1), run("PASS", cand="c2", at=2)]) is None


def test_flaky_clears_only_after_three_consecutive_clean_passes_on_a_later_candidate():
    h = [run("FAIL", at=1), run("PASS", at=2), run("PASS", cand="c2", at=3), run("PASS", cand="c2", at=4)]
    assert pol().flaky_state(h) == "FLAKY"
    assert pol().flaky_state([*h, run("PASS", cand="c2", at=5)]) == "CLEARED"
    assert pol().flaky_state([*h, run("FAIL", cand="c2", at=5), run("PASS", cand="c2", at=6)]) == "FLAKY"


# ------------------------------------------------------------------ quota (§7)
@pytest.mark.parametrize(("used", "level"), [(0, "ok"), (79, "ok"), (80, "warning"), (94, "warning"), (95, "critical"), (120, "critical")])
def test_quota_levels(used, level):
    assert pol().quota_level(used, 100) == level


def test_quota_blocks_only_optional_imports_at_critical():
    assert pol().quota_allows("critical", required=True) is True
    assert pol().quota_allows("critical", required=False) is False
    assert pol().quota_allows("warning", required=False) is True


def test_cleanup_keeps_evidence_of_a_run_linked_to_work_still_awaiting_approval():
    rows = [{"id": "p", "retention_until": NOW - timedelta(days=1), "legal_hold": False, "candidate_sha": "c9", "state": "stored", "pending": True},
            {"id": "q", "retention_until": NOW - timedelta(days=1), "legal_hold": False, "candidate_sha": "c9", "state": "stored", "pending": False}]
    assert pol().cleanup_plan(rows, NOW, pending_candidates=set()) == ["q"]


# ---- independent review 2026-12-14 (finding 4): failing/flaky evidence outlives the FLAKY state --------------------
def test_flaky_and_its_pass_runs_are_kept_like_failures_and_cleanup_spares_uncleared_flaky_cases():
    from datetime import UTC, datetime, timedelta

    from cc_engine.evidence import policy
    t = datetime(2027, 1, 1, tzinfo=UTC)
    assert policy.retention_until(t, "FLAKY", stage_gate=False) == t + timedelta(days=policy.RETENTION_DAYS["fail"])
    rows = [{"id": "f", "state": "stored", "retention_until": t, "case_id": "A-1"},
            {"id": "g", "state": "stored", "retention_until": t, "case_id": "B-1"}]
    assert policy.cleanup_plan(rows, t + timedelta(days=1), pending_candidates=set(), flaky_cases={"A-1"}) == ["g"]


def test_a_run_whose_case_was_flaky_within_the_run_makes_the_case_flaky():
    from datetime import UTC, datetime

    from cc_engine.evidence import policy
    t = datetime(2027, 1, 1, tzinfo=UTC)
    assert policy.flaky_state([{"status": "FLAKY", "candidate_sha": "c", "env_digest": "e", "at": t}]) == "FLAKY"


def test_a_new_run_counts_each_blob_once_and_only_blobs_the_project_lacks():
    """E5-009 failed once on 2026-12-22 (first import after an empty DB): a run whose 109 artifacts held 5.2 MB but only
    0.57 MB of distinct content was counted at 5.2 MB, so 85% of the quota was reported as critical, not warning."""
    from cc_engine.domain import testcenter

    arts = [{"sha256": "a" * 64, "bytes": 100}, {"sha256": "a" * 64, "bytes": 100}, {"sha256": "b" * 64, "bytes": 30},
            {"sha256": "c" * 64, "bytes": 7}]
    assert testcenter.new_bytes(arts, set()) == 137, "the same content twice is stored once"
    assert testcenter.new_bytes(arts, {"b" * 64}) == 107, "content the project already stores costs nothing"
    assert testcenter.new_bytes([], {"a" * 64}) == 0
