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
