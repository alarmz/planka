"""The fake provider fixture itself (W3/W8 test infrastructure). A fixture that silently does not hang, spawn children
or wait for its barrier would make the S1 fault tests vacuous, so its behaviour is tested like product code."""
from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

FAKE = Path(__file__).resolve().parents[2] / "tests/fixtures/fake_provider/fake_cli.py"


def run(scenario: str, dialect: str = "claude", env: dict[str, str] | None = None, timeout: float = 20) -> subprocess.CompletedProcess[str]:
    return subprocess.run([sys.executable, str(FAKE), "--scenario", scenario, "--dialect", dialect], capture_output=True, text=True,
                          timeout=timeout, check=False, env={**os.environ, **(env or {})})


@pytest.mark.parametrize("dialect", ["claude", "codex"])
@pytest.mark.parametrize(("scenario", "rc"), [("success", 0), ("exit_error", 2), ("auth", 1), ("rate_limit", 1), ("malformed", 0),
                                              ("malformed_then_success", 0), ("unknown_event", 0)])
def test_exit_codes(scenario, rc, dialect):
    assert run(scenario, dialect).returncode == rc


@pytest.mark.parametrize("dialect", ["claude", "codex"])
def test_well_formed_scenarios_emit_only_json(dialect):
    for s in ("success", "exit_error", "auth", "rate_limit", "unknown_event"):
        for ln in run(s, dialect).stdout.splitlines():
            json.loads(ln)


def test_malformed_emits_unparseable_lines_and_no_terminal_result():
    out = run("malformed").stdout.splitlines()
    bad = []
    for ln in out:
        try:
            obj = json.loads(ln)
            assert obj.get("type") != "result"
        except json.JSONDecodeError:
            bad.append(ln)
    assert len(bad) == 2


def test_crash_dies_by_sigkill():
    assert run("crash").returncode == -signal.SIGKILL


def test_barrier_waits_until_file_exists(tmp_path):
    barrier = tmp_path / "go"
    p = subprocess.Popen([sys.executable, str(FAKE), "--scenario", "barrier"], stdout=subprocess.PIPE, text=True,
                         env={**os.environ, "CC_FAKE_BARRIER": str(barrier), "CC_FAKE_TICK": "0.1"})
    time.sleep(1.0)
    assert p.poll() is None, "barrier scenario finished before the barrier opened"
    barrier.touch()
    assert p.wait(timeout=10) == 0
    assert '"subtype": "success"' in (p.stdout.read() if p.stdout else "")


def test_hang_ignore_term_survives_sigterm_and_dies_on_sigkill():
    p = subprocess.Popen([sys.executable, str(FAKE), "--scenario", "hang_ignore_term"], stdout=subprocess.DEVNULL)
    time.sleep(0.5)
    p.send_signal(signal.SIGTERM)
    time.sleep(0.5)
    assert p.poll() is None, "must ignore SIGTERM so the runner's SIGKILL escalation is exercised"
    p.kill()
    assert p.wait(timeout=5) == -signal.SIGKILL


def test_child_procs_spawns_descendants_in_its_process_group(tmp_path):
    trace = tmp_path / "trace.jsonl"
    p = subprocess.Popen([sys.executable, str(FAKE), "--scenario", "child_procs"], stdout=subprocess.DEVNULL, start_new_session=True,
                         env={**os.environ, "CC_FAKE_TRACE": str(trace)})
    try:
        deadline = time.time() + 10
        while not trace.exists() and time.time() < deadline:
            time.sleep(0.1)
        rec = json.loads(trace.read_text().splitlines()[-1])
        assert len(rec["children"]) == 2
        time.sleep(0.3)
        members = subprocess.run(["pgrep", "-g", str(p.pid)], capture_output=True, text=True, check=False).stdout.split()
        assert len(members) >= 4, f"expected fixture + 2 children + grandchild in pgid, got {members}"
    finally:
        os.killpg(p.pid, signal.SIGKILL)
        p.wait(timeout=5)
    time.sleep(0.3)
    assert subprocess.run(["pgrep", "-g", str(p.pid)], capture_output=True, check=False).returncode == 1, "group cleanup left processes"


def test_trace_records_argv_and_env_keys_but_not_values(tmp_path):
    trace = tmp_path / "t.jsonl"
    run("success", env={"CC_FAKE_TRACE": str(trace), "CC_SOME_SECRET": "s3cr3t-value"})
    rec = json.loads(trace.read_text())
    assert "CC_SOME_SECRET" in rec["env_keys"] and "s3cr3t-value" not in trace.read_text()


@pytest.mark.parametrize("dialect", ["claude", "codex"])
def test_rate_limit_retry_after_is_configurable(dialect):
    """ADR-0011 §10: F2-010 needs a known Retry-After to check that the backoff respects it."""
    assert "retry after 45s" in run("rate_limit", dialect, env={"CC_FAKE_RETRY_AFTER": "45"}).stdout
    assert "retry after 30s" in run("rate_limit", dialect).stdout


@pytest.mark.parametrize("dialect", ["claude", "codex"])
def test_auth_prints_the_canary_only_when_given(dialect):
    """ADR-0011 §10: F2-009 plants a synthetic credential in the auth error and checks nobody keeps or shows it."""
    canary = "sk-ant-api03-CANARYdeadbeef"
    assert canary in run("auth", dialect, env={"CC_FAKE_CANARY": canary}).stdout
    assert "CANARY" not in run("auth", dialect).stdout


@pytest.mark.parametrize("dialect", ["claude", "codex"])
@pytest.mark.parametrize(("scenario", "verdict"), [("review_accept", "accept"), ("review_changes", "changes_requested"),
                                                   ("validate_pass", "pass"), ("validate_fail", "fail")])
def test_stage_scenarios_emit_a_structured_verdict_message(scenario, verdict, dialect):
    """ADR-0012 §5: review/validation verdicts are a JSON agent message, identical in both dialects; exit 0."""
    p = run(scenario, dialect)
    assert p.returncode == 0
    texts = []
    for ln in p.stdout.splitlines():
        o = json.loads(ln)
        if dialect == "claude" and o.get("type") == "assistant":
            texts += [c.get("text", "") for c in o["message"]["content"] if c.get("type") == "text"]
        if dialect == "codex" and o.get("type") == "item.completed" and o["item"].get("type") == "agent_message":
            texts.append(o["item"]["text"])
    verdicts = [json.loads(t)["cc_verdict"] for t in texts if t.startswith("{")]
    assert verdicts == [verdict]


# ------------------------------------------------------------------ ADR-0013 §1: work in a real git workspace
def _git(*args: str, cwd: Path) -> str:
    env = {"PATH": os.environ["PATH"], "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "HOME": "/nonexistent",
           "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x.invalid", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@x.invalid"}
    return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout.strip()


def _ws(tmp_path: Path) -> Path:
    ws = tmp_path / "ws"
    ws.mkdir()
    _git("init", "-q", "-b", "main", cwd=ws)
    (ws / "README.md").write_text("seed\n")
    _git("add", "-A", cwd=ws)
    _git("commit", "-q", "-m", "seed", cwd=ws)
    return ws


def run_in(ws: Path, scenario: str, dialect: str = "claude") -> subprocess.CompletedProcess[str]:
    return subprocess.run([sys.executable, str(FAKE), "--scenario", scenario, "--dialect", dialect], capture_output=True, text=True,
                          timeout=20, check=False, cwd=ws, env={"PATH": os.environ["PATH"]})


@pytest.mark.parametrize("scenario", ["success", "malformed_then_success", "long_task"])
def test_dev_scenarios_change_a_git_workspace(tmp_path, scenario):
    ws = _ws(tmp_path)
    assert run_in(ws, scenario).returncode == 0
    changed = _git("status", "--porcelain", cwd=ws).splitlines()
    assert changed and all(".cc/" not in c and "README.md" not in c for c in changed), changed


def test_dev_scenarios_leave_a_non_git_directory_alone(tmp_path):
    assert run_in(tmp_path, "success").returncode == 0
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize(("scenario", "path"), [("smoke_break", "README.md"), ("protected_change", ".cc/smoke.json")])
def test_fault_scenarios_touch_the_named_path(tmp_path, scenario, path):
    ws = _ws(tmp_path)
    assert run_in(ws, scenario).returncode == 0
    assert path in _git("status", "--porcelain", "--untracked-files=all", cwd=ws)  # list new files, not collapsed dirs


@pytest.mark.parametrize("scenario", ["review_accept", "validate_pass"])
def test_stage_verdict_names_the_checked_out_candidate(tmp_path, scenario):
    ws = _ws(tmp_path)
    head = _git("rev-parse", "HEAD", cwd=ws)
    p = run_in(ws, scenario)
    texts = [c["text"] for ln in p.stdout.splitlines() if json.loads(ln).get("type") == "assistant"
             for c in json.loads(ln)["message"]["content"] if c.get("type") == "text"]
    v = [json.loads(t) for t in texts if t.startswith("{")]
    assert v and v[0]["candidate_sha"] == head
    assert _git("status", "--porcelain", cwd=ws) == ""  # a stage never changes the workspace
