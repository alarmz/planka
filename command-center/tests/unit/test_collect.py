"""Collector: maps real runner outputs into canonical evidence layout + signed manifest (SPEC §10)."""
import base64
import json
import subprocess
from pathlib import Path

from cc_evidence import collect
from cc_evidence.verify import verify_run
from conftest import KEY

PNG = b"\x89PNG\r\n\x1a\n" + b"p" * 32


def _video(p: Path):
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=5", "-t", "1", "-c:v", "libvpx", str(p)], check=True)


def make_playwright_raw(raw: Path, status="passed", case="B0-001", with_video=True):
    tr = raw / "test-results" / "t1"
    tr.mkdir(parents=True)
    if with_video:
        _video(tr / "video.webm")
    (tr / "trace.zip").write_bytes(b"PK\x03\x04" + b"t" * 32)
    (tr / "test-finished-1.png").write_bytes(PNG)
    atts = [{"name": "checkpoint-01", "contentType": "image/png", "body": base64.b64encode(PNG).decode()},
            {"name": "screenshot", "contentType": "image/png", "path": str(tr / "test-finished-1.png")},
            {"name": "console-errors.json", "contentType": "application/json", "body": base64.b64encode(b'{"unexpected":[]}').decode()},
            {"name": "trace", "contentType": "application/zip", "path": str(tr / "trace.zip")}]
    if with_video:
        atts.append({"name": "video", "contentType": "video/webm", "path": str(tr / "video.webm")})
    results = {"suites": [{"specs": [{"title": f"{case} | x", "tests": [{"status": "expected" if status == "passed" else "unexpected",
               "annotations": [{"type": "case_id", "description": case}],
               "results": [{"status": status, "retry": 0, "duration": 1234, "attachments": atts}]}]}]}]}
    (raw / "results.json").write_text(json.dumps(results))
    (raw / "assertions").mkdir()
    (raw / "assertions" / "t1-0.json").write_text(json.dumps({"case_id": case, "retry": 0, "status": status,
                                                               "assertions": [{"title": "a", "ok": True}, {"title": "b", "ok": status == "passed"}]}))
    (raw / "junit.xml").write_text("<testsuites/>")
    (raw / "html").mkdir()
    (raw / "html" / "index.html").write_text("<html></html>")


def write_logs(run: Path):
    (run / "app-logs").mkdir(parents=True, exist_ok=True)
    (run / "app-logs" / "planka.log").write_text("planka log\n")


META = dict(project_id="command-center", stage="S0", profile="fake", spec_digest="c" * 64, commit_sha="a" * 40,
            candidate_sha="a" * 40, target_sha=None, env_digest="d" * 64, runner_identity="alarm", verifier_identity="cc-verifier-s0",
            command_ref="make test-e2e", started_at="2026-12-11T00:00:00Z", finished_at="2026-12-11T00:01:00Z")


def test_playwright_pass_produces_verified_manifest(tmp_path):
    run = tmp_path / "run"
    make_playwright_raw(run / "raw")
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-111111111111", key=KEY, expected_case_ids=["B0-001"], **META)
    assert m["results"][0]["status"] == "PASS" and m["results"][0]["assertions_count"] == 2
    types = {a["type"] for a in m["artifacts"] if a["case_id"] == "B0-001"}
    assert {"video", "trace", "final_screenshot", "checkpoint_screenshot", "assertion_result", "service_log", "console_log"} <= types
    assert verify_run(run, KEY, {"B0-001": "ui"}) == []
    assert m["verdict"] == "PASS"


def test_playwright_fail_maps_to_fail_and_run_verdict_fail(tmp_path):
    run = tmp_path / "run"
    make_playwright_raw(run / "raw", status="failed")
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-111111111112", key=KEY, expected_case_ids=["B0-001"], **META)
    assert m["results"][0]["status"] == "FAIL" and m["verdict"] == "FAIL"


def test_missing_video_marks_evidence_incomplete(tmp_path):
    run = tmp_path / "run"
    make_playwright_raw(run / "raw", with_video=False)
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-111111111113", key=KEY, expected_case_ids=["B0-001"], **META)
    assert m["results"][0]["status"] == "EVIDENCE_INCOMPLETE" and m["verdict"] == "EVIDENCE_INCOMPLETE"


def test_expected_case_not_executed_is_not_run(tmp_path):
    run = tmp_path / "run"
    make_playwright_raw(run / "raw")
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-111111111114", key=KEY, expected_case_ids=["B0-001", "B0-002"], **META)
    st = {r["case_id"]: r["status"] for r in m["results"]}
    assert st["B0-002"] == "NOT_RUN" and m["verdict"] != "PASS"


def make_pytest_raw(run: Path, outcome: str, message: str = ""):
    raw = run / "raw-terminal"
    (raw / "B0-004").mkdir(parents=True)
    body = "" if outcome == "pass" else f'<failure message="{message}">x</failure>'
    (raw / "junit.xml").write_text(f'<testsuites><testsuite name="pytest"><testcase classname="tests.terminal.test_b0_004_doctor" '
                                   f'name="test_B0_004_report" time="0.5">{body}</testcase></testsuite></testsuites>')
    (raw / "B0-004" / "assertions.json").write_text(json.dumps([{"case_id": "B0-004", "assertion": "x", "ok": True}]))
    (run / "terminal").mkdir(parents=True, exist_ok=True)
    (run / "terminal" / "session.typescript").write_text("$ pytest\n")
    (run / "terminal" / "session.timing").write_text("0.1 8\n")
    (run / "terminal" / "command.log").write_text("pytest tests/terminal -> exit 0\n")


def test_pytest_pass(tmp_path):
    run = tmp_path / "run"
    make_pytest_raw(run, "pass")
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-111111111115", key=KEY, expected_case_ids=["B0-004"], **META)
    assert m["results"][0]["status"] == "PASS"
    assert verify_run(run, KEY, {"B0-004": "terminal"}) == []
    assert "terminal_recording" in {a["type"] for a in m["artifacts"]}


def test_pytest_blocked_prefix_maps_to_blocked(tmp_path):
    run = tmp_path / "run"
    make_pytest_raw(run, "fail", "BLOCKED: unresolved owner decisions")
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-111111111116", key=KEY, expected_case_ids=["B0-004"], **META)
    assert m["results"][0]["status"] == "BLOCKED" and m["verdict"] == "BLOCKED"


def test_pytest_real_failure_beats_blocked(tmp_path):
    run = tmp_path / "run"
    make_pytest_raw(run, "fail", "AssertionError: secret printed")
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-111111111117", key=KEY, expected_case_ids=["B0-004"], **META)
    assert m["results"][0]["status"] == "FAIL"


def test_pytest_blocked_real_junit_format_maps_to_blocked(tmp_path):
    """Regression (run d29bcf76): real pytest junit writes 'Failed: BLOCKED: ...' for pytest.fail(pytrace=False)."""
    run = tmp_path / "run"
    make_pytest_raw(run, "fail", "Failed: BLOCKED: unresolved owner decisions: D-01")
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-111111111118", key=KEY, expected_case_ids=["B0-004"], **META)
    assert m["results"][0]["status"] == "BLOCKED"


def test_pytest_blocked_text_elsewhere_is_still_fail(tmp_path):
    run = tmp_path / "run"
    make_pytest_raw(run, "fail", "AssertionError: expected BLOCKED: got PASS")
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-111111111119", key=KEY, expected_case_ids=["B0-004"], **META)
    assert m["results"][0]["status"] == "FAIL"


def test_case_with_pass_and_blocked_testcases_is_blocked_not_flaky(tmp_path):
    """Regression (run 0deaa403): two different testcases of one case (PASS + BLOCKED) are not flakiness."""
    run = tmp_path / "run"
    make_pytest_raw(run, "pass")
    raw = run / "raw-terminal"
    (raw / "junit.xml").write_text('<testsuites><testsuite name="pytest">'
                                   '<testcase classname="t" name="test_B0_004_report" time="0.1"/>'
                                   '<testcase classname="t" name="test_B0_004_decisions" time="0.1">'
                                   '<failure message="Failed: BLOCKED: D-01">x</failure></testcase>'
                                   '</testsuite></testsuites>')
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-11111111111a", key=KEY, expected_case_ids=["B0-004"], **META)
    assert m["results"][0]["status"] == "BLOCKED"


def _junit(run: Path, body: str):
    raw = run / "raw-terminal"
    raw.mkdir(parents=True, exist_ok=True)
    (raw / "junit.xml").write_text(f'<testsuites><testsuite name="pytest">{body}</testsuite></testsuites>')
    (run / "terminal").mkdir(parents=True, exist_ok=True)
    (run / "terminal" / "command.log").write_text("cmd -> exit 0\n")
    (run / "terminal" / "session.typescript").write_text("$ x\n")


def test_suite_override_maps_unprefixed_tests_to_one_case(tmp_path):
    run = tmp_path / "run"
    _junit(run, '<testcase classname="c" name="test_schema_valid" time="0.1"/><testcase classname="c" name="test_openapi" time="0.1"/>')
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-11111111111b", key=KEY, expected_case_ids=["B0-006"],
                               terminal_case_override="B0-006", **META)
    r = m["results"][0]
    assert r["case_id"] == "B0-006" and r["status"] == "PASS" and r["assertions_count"] == 2
    assert verify_run(run, KEY, {"B0-006": "terminal"}) == []


def test_skipped_testcase_is_not_pass_and_unmatched_ignored(tmp_path):
    run = tmp_path / "run"
    _junit(run, '<testcase classname="c" name="test_B0_005_x" time="0.1"><skipped message="no"/></testcase>'
                '<testcase classname="c" name="helper_not_a_case" time="0.1"/>')
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-11111111111c", key=KEY, expected_case_ids=["B0-005"], **META)
    assert [(r["case_id"], r["status"]) for r in m["results"]] == [("B0-005", "SKIPPED")] and m["verdict"] == "BLOCKED"


def test_no_reports_at_all_is_not_run(tmp_path):
    run = tmp_path / "run"
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-11111111111d", key=KEY, expected_case_ids=["B0-001"], **META)
    assert m["results"][0]["status"] == "NOT_RUN" and m["verdict"] == "BLOCKED"


def test_extra_json_attachment_and_missing_attachment_file(tmp_path):
    run = tmp_path / "run"
    make_playwright_raw(run / "raw")
    rep = json.loads((run / "raw" / "results.json").read_text())
    atts = rep["suites"][0]["specs"][0]["tests"][0]["results"][0]["attachments"]
    atts.append({"name": "assertion-summary.json", "contentType": "application/json", "body": base64.b64encode(b'{"ok":1}').decode()})
    atts.append({"name": "video", "contentType": "video/webm", "path": str(run / "raw" / "gone.webm")})
    (run / "raw" / "results.json").write_text(json.dumps(rep))
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-11111111111e", key=KEY, expected_case_ids=["B0-001"], **META)
    assert any(a["relpath"].endswith("attach-assertion-summary.json") for a in m["artifacts"])
    assert m["results"][0]["status"] == "PASS"


def test_invalid_metadata_raises(tmp_path):
    import pytest
    run = tmp_path / "run"
    make_playwright_raw(run / "raw")
    write_logs(run)
    with pytest.raises(ValueError):
        collect.build_manifest(run, run_id="not-a-uuid", key=KEY, expected_case_ids=["B0-001"], **META)


# --- regressions from independent review of 7ca18511 ---

def test_nonzero_runner_exit_with_all_pass_is_infra_error(tmp_path):
    run = tmp_path / "run"
    make_playwright_raw(run / "raw")
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-11111111112a", key=KEY, expected_case_ids=["B0-001"], runner_exit=1, **META)
    assert m["verdict"] == "INFRA_ERROR" and m["results"][0]["status"] == "INFRA_ERROR"


def test_nonzero_exit_explained_by_blocked_keeps_blocked(tmp_path):
    run = tmp_path / "run"
    make_pytest_raw(run, "fail", "Failed: BLOCKED: D-01")
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-11111111112b", key=KEY, expected_case_ids=["B0-004"], runner_exit=1, **META)
    assert m["results"][0]["status"] == "BLOCKED"


def test_recorded_failed_assertion_downgrades_pass(tmp_path):
    run = tmp_path / "run"
    make_pytest_raw(run, "pass")
    (run / "raw-terminal" / "B0-004" / "assertions.json").write_text(json.dumps(
        [{"case_id": "B0-004", "assertion": "teardown", "ok": False}, {"case_id": "B0-004", "assertion": "x", "ok": True}]))
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-11111111112c", key=KEY, expected_case_ids=["B0-004"], **META)
    assert m["results"][0]["status"] == "FAIL"


def test_results_list_executed_tests(tmp_path):
    run = tmp_path / "run"
    make_pytest_raw(run, "pass")
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-11111111112d", key=KEY, expected_case_ids=["B0-004"], **META)
    assert m["results"][0]["tests"] == [{"name": "test_B0_004_report", "status": "PASS"}]


def test_playwright_results_list_test_titles(tmp_path):
    run = tmp_path / "run"
    make_playwright_raw(run / "raw")
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-11111111112e", key=KEY, expected_case_ids=["B0-001"], **META)
    assert m["results"][0]["tests"] == [{"name": "B0-001 | x", "status": "PASS"}]


def test_traces_and_videos_marked_restricted(tmp_path):
    """Traces/videos contain the synthetic login and bearer tokens: restrict them (review of 7ca18511)."""
    run = tmp_path / "run"
    make_playwright_raw(run / "raw")
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-11111111112f", key=KEY, expected_case_ids=["B0-001"], **META)
    assert {a["sensitivity"] for a in m["artifacts"] if a["type"] in ("trace", "video")} == {"restricted"}


def test_multi_page_test_keeps_every_video_and_screenshot_verifiable(tmp_path):
    """Regression (S1 run 6e0167f5): a test with several pages attaches several `video`/`screenshot` files; they were all
    copied to video.webm/final.png, so later copies overwrote earlier ones after hashing and verification failed."""
    run = tmp_path / "run"
    make_playwright_raw(run / "raw")
    tr2 = run / "raw" / "test-results" / "t1-page2"
    tr2.mkdir(parents=True)
    _video(tr2 / "video.webm")
    with (tr2 / "video.webm").open("ab") as f:
        f.write(b"\0" * 10)  # different bytes from the first page's video
    (tr2 / "page2.png").write_bytes(PNG + b"second page")
    rep = json.loads((run / "raw" / "results.json").read_text())
    atts = rep["suites"][0]["specs"][0]["tests"][0]["results"][0]["attachments"]
    atts += [{"name": "video", "contentType": "video/webm", "path": str(tr2 / "video.webm")},
             {"name": "screenshot", "contentType": "image/png", "path": str(tr2 / "page2.png")}]
    (run / "raw" / "results.json").write_text(json.dumps(rep))
    write_logs(run)
    m = collect.build_manifest(run, run_id="11111111-1111-4111-8111-111111111f01", key=KEY, expected_case_ids=["B0-001"], **META)
    videos = [a for a in m["artifacts"] if a["type"] == "video"]
    shots = [a for a in m["artifacts"] if a["type"] == "final_screenshot"]
    assert len(videos) == 2 and len({a["relpath"] for a in videos}) == 2
    assert len(shots) == 2 and len({a["relpath"] for a in shots}) == 2
    assert verify_run(run, KEY, {"B0-001": "ui"}) == []
