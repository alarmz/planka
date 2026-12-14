"""S5 run intake (ADR-0016 §9, E5-003): a run whose signed manifest is valid but whose evidence files are missing or altered is
indexed as EVIDENCE_INCOMPLETE (shown, never PASS); a manifest that is not signed by the verifier is refused outright.
TDD RED: cc_engine.evidence.intake does not exist before the GREEN phase."""
from __future__ import annotations

import hashlib
from pathlib import Path


def intake():
    from cc_engine.evidence import intake as m
    return m


def art(tmp: Path, aid: str, case: str, typ: str, body: bytes | None, rel: str | None = None):
    rel = rel or f"e2e/{case}/{aid}.bin"
    if body is not None:
        (tmp / rel).parent.mkdir(parents=True, exist_ok=True)
        (tmp / rel).write_bytes(body)
    data = body if body is not None else b"original"
    return {"id": aid, "case_id": case, "type": typ, "relpath": rel, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def test_classify_separates_good_missing_and_altered_files(tmp_path: Path):
    good = art(tmp_path, "v", "A-1", "video", b"vid")
    gone = art(tmp_path, "t", "A-1", "trace", None)
    bad = art(tmp_path, "s", "A-1", "final_screenshot", b"png")
    (tmp_path / bad["relpath"]).write_bytes(b"PNG-changed")
    ok, problems = intake().classify(tmp_path, [good, gone, bad])
    assert [a["id"] for a in ok] == ["v"]
    assert problems == {"t": "missing", "s": "hash_mismatch"}


def test_classify_refuses_paths_outside_the_run_and_symlinks(tmp_path: Path):
    out = tmp_path.parent / "outside.bin"
    out.write_bytes(b"x")
    esc = {"id": "e", "case_id": "A-1", "type": "trace", "relpath": "../outside.bin", "bytes": 1, "sha256": hashlib.sha256(b"x").hexdigest()}
    (tmp_path / "real").write_bytes(b"x")
    (tmp_path / "link").symlink_to(tmp_path / "real")
    lnk = {"id": "l", "case_id": "A-1", "type": "trace", "relpath": "link", "bytes": 1, "sha256": hashlib.sha256(b"x").hexdigest()}
    ok, problems = intake().classify(tmp_path, [esc, lnk])
    assert ok == [] and problems == {"e": "outside_run", "l": "not_regular"}


def test_case_status_is_evidence_incomplete_when_a_required_type_is_missing():
    results = [{"case_id": "A-1", "status": "PASS"}, {"case_id": "B-1", "status": "PASS"}, {"case_id": "C-1", "status": "FAIL"}]
    stored = {"A-1": {"video", "trace"}, "B-1": {"trace"}, "C-1": set()}
    need = {"A-1": ["video", "trace"], "B-1": ["video", "trace"], "C-1": ["video"]}
    out = intake().case_statuses(results, stored, need)
    assert out == {"A-1": "PASS", "B-1": "EVIDENCE_INCOMPLETE", "C-1": "FAIL"}, "a FAIL stays FAIL; only a PASS without its evidence is downgraded"


# ---- independent review 2026-12-14 (findings 1, 3, 10) -------------------------------------------------------------
def test_verifier_findings_downgrade_the_pass_of_the_case_they_name():
    results = [{"case_id": "A-1", "status": "PASS"}, {"case_id": "B-1", "status": "PASS"}]
    stored = {"A-1": {"video"}, "B-1": {"video"}}
    need = {"A-1": ["video"], "B-1": ["video"]}
    out = intake().case_statuses(results, stored, need, findings=["A-1: PASS with zero assertions"])
    assert out == {"A-1": "EVIDENCE_INCOMPLETE", "B-1": "PASS"}
    out = intake().case_statuses(results, stored, need, findings=["B-1/video (e2e/B-1/v.webm): video not decodable"])
    assert out == {"A-1": "PASS", "B-1": "EVIDENCE_INCOMPLETE"}


def test_a_finding_that_names_no_case_of_the_run_downgrades_every_pass():
    results = [{"case_id": "A-1", "status": "PASS"}, {"case_id": "B-1", "status": "FAIL"}]
    out = intake().case_statuses(results, {"A-1": {"video"}}, {"A-1": ["video"]}, findings=["run-x: something about the run"])
    assert out == {"A-1": "EVIDENCE_INCOMPLETE", "B-1": "FAIL"}


def test_a_case_missing_from_the_catalog_is_still_downgraded_by_its_findings():
    out = intake().case_statuses([{"case_id": "Z-9", "status": "PASS"}], {}, {}, findings=["Z-9: EVIDENCE_INCOMPLETE missing video"])
    assert out == {"Z-9": "EVIDENCE_INCOMPLETE"}


def test_fail_then_pass_of_the_same_case_within_one_run_is_flaky_not_pass():
    results = [{"case_id": "A-1", "status": "FAIL", "attempt": 0}, {"case_id": "A-1", "status": "PASS", "attempt": 1}]
    assert intake().case_statuses(results, {"A-1": {"video"}}, {"A-1": ["video"]}) == {"A-1": "FLAKY"}


def test_classify_reports_an_unreadable_file_instead_of_aborting(tmp_path: Path):
    a = art(tmp_path, "u", "A-1", "trace", b"data")
    (tmp_path / a["relpath"]).chmod(0)
    try:
        ok, problems = intake().classify(tmp_path, [a])
    finally:
        (tmp_path / a["relpath"]).chmod(0o644)
    assert ok == [] and problems == {"u": "unreadable"}
