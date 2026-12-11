"""CLI wiring: collect/verify/gate commands, exit codes, key handling, spec digest."""
import json
import stat

import pytest
from cc_evidence import cli
from conftest import CAND, KEY
from test_collect import META, make_playwright_raw, write_logs


@pytest.fixture()
def isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(cli, "KEY_FILE", tmp_path / "state" / "verifier.key")
    monkeypatch.setattr(cli, "ARTIFACTS", tmp_path / "artifacts")
    monkeypatch.setattr(cli, "CC_ROOT", tmp_path)
    (tmp_path / "docs" / "acceptance").mkdir(parents=True)
    return tmp_path


def test_spec_digest_is_stable_sha256():
    d = cli.spec_digest()
    assert len(d) == 64 and d == cli.spec_digest()


def test_verifier_key_created_0600_and_reused(isolated):
    k1 = cli.verifier_key()
    mode = stat.S_IMODE((isolated / "state" / "verifier.key").stat().st_mode)
    assert mode == 0o600 and len(k1) == 32 and cli.verifier_key() == k1


def test_catalog_and_registry_load():
    assert len(cli.catalog()) == 72
    assert cli.registry()["B0-001"].endswith("B0-001.spec.ts")


def _collect(run, *extra):
    return cli.main(["collect", "--run-dir", str(run), "--stage", "S0", "--expected", "B0-001", "--env-digest", "d" * 64,
                     "--command-ref", "t", "--started-at", META["started_at"], "--finished-at", META["finished_at"], "--candidate", CAND, *extra])


def test_collect_then_verify_ok(isolated, capsys):
    run = isolated / "artifacts" / "S0" / CAND / "11111111-1111-4111-8111-111111111121"
    make_playwright_raw(run / "raw")
    write_logs(run)
    assert _collect(run) == 0
    summary = json.loads((run / "summary.json").read_text())
    assert summary["verdict"] == "PASS" and summary["evidence_errors"] == []
    assert cli.main(["verify", "--run-dir", str(run)]) == 0


def test_verify_detects_tamper(isolated):
    run = isolated / "artifacts" / "S0" / CAND / "11111111-1111-4111-8111-111111111122"
    make_playwright_raw(run / "raw")
    write_logs(run)
    _collect(run)
    (run / "app-logs" / "planka.log").write_text("edited")
    assert cli.main(["verify", "--run-dir", str(run)]) == 1


def test_gate_exit_codes(isolated, monkeypatch):
    ui_ev = ["video", "trace", "final_screenshot", "checkpoint_screenshot", "assertion_result", "service_log"]
    monkeypatch.setattr(cli, "catalog", lambda: [{"case_id": "B0-001", "stage": "S0", "mode": "ui", "required": True, "profile": "fake",
                                                  "required_evidence": ui_ev}])
    monkeypatch.setattr(cli, "registry", lambda: {"B0-001": "tests/e2e/baseline/B0-001.spec.ts"})
    monkeypatch.setattr(cli, "required_tests", lambda: {"B0-001": ["B0-001 | x"]})
    monkeypatch.setattr(cli, "spec_digest", lambda: "c" * 64)
    run = isolated / "artifacts" / "S0" / CAND / "11111111-1111-4111-8111-111111111123"
    make_playwright_raw(run / "raw")
    write_logs(run)
    _collect(run)
    assert cli.main(["gate", "--stage", "S0", "--candidate", CAND]) == 2  # no review -> BLOCKED
    (isolated / "docs" / "acceptance" / "reviews").mkdir()
    (isolated / "docs" / "acceptance" / "reviews" / f"{CAND}.json").write_text(json.dumps(
        {"review_id": "r", "author": "claude-ai01", "reviewer": "codex-ai01", "candidate_sha": CAND, "verdict": "approve"}))
    s0 = ("license", "security_plan", "contracts_freeze", "independent_verifier")
    (isolated / "docs" / "acceptance" / "approvals.json").write_text(json.dumps({a: {"approved": True} for a in s0}))
    assert cli.main(["gate", "--stage", "S0", "--candidate", CAND, "--authors", "claude-ai01"]) == 0
    (isolated / "docs" / "acceptance" / "reviews" / f"{CAND}.json").write_text(json.dumps(
        {"review_id": "r", "author": "claude-ai01", "reviewer": "claude-ai01", "candidate_sha": CAND, "verdict": "approve"}))
    assert cli.main(["gate", "--stage", "S0", "--candidate", CAND, "--authors", "claude-ai01"]) == 1
    assert list((isolated / "artifacts" / "S0" / CAND).glob("gate-*.json"))
    assert KEY  # fixture key unused here; CLI uses its own isolated key



def test_approval_values_must_be_literal_true(isolated, monkeypatch):
    (isolated / "docs" / "acceptance" / "approvals.json").write_text(json.dumps(
        {"license": {"approved": "false"}, "security_plan": {"approved": 1}, "contracts_freeze": {"approved": True}}))
    assert cli.load_approvals() == {"license": False, "security_plan": False, "contracts_freeze": True}


def test_registry_required_tests_loaded():
    rt = cli.required_tests()
    assert rt["B0-004"] == ["test_B0_004_report_contents_and_redaction", "test_B0_004_no_unresolved_blocking_decisions"]
    assert set(rt["B0-003"]) == {"B0-003 | positive control", "test_B0_003_negative_control_fails_and_gate_rejects"}
