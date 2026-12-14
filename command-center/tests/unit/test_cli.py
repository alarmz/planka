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


def test_select_is_cumulative_by_stage_and_ignores_later_stages(tmp_path, monkeypatch):
    """Stage regression = all cases of this and earlier stages (SPEC §8); later-stage RED tests must not leak in."""
    for rel in ["tests/terminal/test_b0_004_doctor.py", "tests/terminal/test_c1_003_dual_scheduler.py", "tests/terminal/conftest.py",
                "tests/e2e/baseline/B0-001.spec.ts", "tests/e2e/s1/C1-001.spec.ts", "tests/e2e/negative-control/B0-003-negative.spec.ts",
                "tests/e2e/support/s1.ts", "tests/terminal/test_d2_001_x.py"]:
        (tmp_path / rel).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / rel).write_text("")
    monkeypatch.setattr(cli, "CC_ROOT", tmp_path)
    monkeypatch.setattr(cli, "catalog", lambda: [{"case_id": "B0-001", "stage": "S0"}, {"case_id": "B0-004", "stage": "S0"},
                                                 {"case_id": "C1-001", "stage": "S1"}, {"case_id": "C1-003", "stage": "S1"},
                                                 {"case_id": "D2-001", "stage": "S2"}, {"case_id": "B0-003", "stage": "S0"}])
    assert cli.select_tests("S0", "terminal") == ["tests/terminal/test_b0_004_doctor.py"]
    assert cli.select_tests("S1", "terminal") == ["tests/terminal/test_b0_004_doctor.py", "tests/terminal/test_c1_003_dual_scheduler.py"]
    assert cli.select_tests("S0", "e2e") == ["tests/e2e/baseline/B0-001.spec.ts"]
    assert cli.select_tests("S1", "e2e") == ["tests/e2e/baseline/B0-001.spec.ts", "tests/e2e/s1/C1-001.spec.ts"]


def test_select_with_no_matching_files_fails_loudly(tmp_path, monkeypatch):
    monkeypatch.setattr(cli, "CC_ROOT", tmp_path)
    monkeypatch.setattr(cli, "catalog", lambda: [{"case_id": "B0-001", "stage": "S0"}])
    assert cli.main(["select", "--stage", "S0", "--suite", "terminal"]) == 4


def test_select_splits_runs_by_profile(tmp_path, monkeypatch):
    """ADR-0018: a run has ONE profile (gate checks it per case); sandbox cases run in their own PROFILE=sandbox run and never
    leak into the default fake run of the same stage."""
    for rel in ["tests/e2e/baseline/B0-001.spec.ts", "tests/e2e/s4/G4-001.spec.ts", "tests/terminal/test_g4_005_dedup.py",
                "tests/terminal/test_b0_004_doctor.py"]:
        (tmp_path / rel).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / rel).write_text("")
    monkeypatch.setattr(cli, "CC_ROOT", tmp_path)
    monkeypatch.setattr(cli, "catalog", lambda: [{"case_id": "B0-001", "stage": "S0"}, {"case_id": "B0-004", "stage": "S0", "profile": "fake"},
                                                 {"case_id": "G4-001", "stage": "S4", "profile": "sandbox"},
                                                 {"case_id": "G4-005", "stage": "S4", "profile": "sandbox"}])
    assert cli.select_tests("S4", "e2e") == ["tests/e2e/baseline/B0-001.spec.ts"]
    assert cli.select_tests("S4", "e2e", "sandbox") == ["tests/e2e/s4/G4-001.spec.ts"]
    assert cli.select_tests("S4", "terminal", "sandbox") == ["tests/terminal/test_g4_005_dedup.py"]
    assert cli.select_tests("S3", "e2e", "sandbox") == []
    assert cli.main(["select", "--stage", "S4", "--suite", "e2e", "--profile", "sandbox"]) == 0
