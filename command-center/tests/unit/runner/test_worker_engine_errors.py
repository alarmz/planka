"""Internal S3 review R1 (SPEC §5.1): an Engine that answers 5xx is not "contact". The runner must keep retrying, self-fence
after lease_s, stop the provider group and send a recovery report: never abandon a live provider."""
from __future__ import annotations

import argparse
import os
import sys
import time
from pathlib import Path
from typing import Any

import pytest

FAKE = Path(__file__).resolve().parents[3] / "tests/fixtures/fake_provider/fake_cli.py"


class FailingGateway:
    """Every call is answered with HTTP 500 (Engine up, its DB down)."""

    def __init__(self) -> None:
        self.calls: list[str] = []

    def post(self, path: str, body: dict[str, Any], key: str | None = None) -> tuple[int, Any]:
        self.calls.append(path)
        return 500, {"code": "internal"}


def attempt(tmp: Path, gw: Any, scenario: str = "hang"):
    from cc_runner import worker as w
    claim = {"attempt_id": "a-1", "epoch": 1, "fencing_token": "t",
             "envelope": {"stage_kind": "dev", "deadlines": {"heartbeat_s": 0.2, "lease_s": 1.5}}}
    args = argparse.Namespace(provider=str(FAKE), scenario=scenario, dialect="claude", grace_s=0.5, raw_dir=str(tmp),
                              barrier=None, fake_trace=None, fake_env=None)
    a = w.Attempt(gw, claim, args)
    return w, a


def test_call_treats_5xx_as_no_contact_and_self_fences(tmp_path, monkeypatch):
    w, a = attempt(tmp_path, FailingGateway())
    monkeypatch.setattr(w.time, "sleep", lambda s: None)
    t0 = time.monotonic()
    with pytest.raises(w.Fenced):
        while time.monotonic() - t0 < 5:
            a.call("/attempts/a-1/events", {"events": []})
    assert a.fenced.is_set()


def alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    st = Path(f"/proc/{pid}/stat")
    return st.exists() and st.read_text().split()[2] != "Z"


def test_provider_is_stopped_and_reported_when_the_engine_keeps_failing(tmp_path, monkeypatch):
    gw = FailingGateway()
    w, a = attempt(tmp_path, gw)
    monkeypatch.setattr(w, "REPORT_FOR_S", 2)
    monkeypatch.setattr(sys, "executable", sys.executable)
    done = {}

    def run():
        try:
            a.run_provider()
        except Exception as e:  # noqa: BLE001 - the test records what escaped
            done["exc"] = e
    import threading
    th = threading.Thread(target=run, daemon=True)
    th.start()
    try:
        th.join(30)
        assert not th.is_alive(), "run_provider never returned"
        assert a.proc is not None
        pid = a.proc.pid
        for _ in range(50):
            if not alive(pid):
                break
            time.sleep(0.1)
        assert not alive(pid), "provider left running after the Engine failed"
        assert any(p.endswith("/recovery-report") for p in gw.calls), gw.calls
    finally:  # never leave the test's own provider behind (only its own process group)
        if a.proc is not None and a.proc.poll() is None:
            os.killpg(a.proc.pid, 9)
            a.proc.wait()


class OkGateway:
    def __init__(self) -> None:
        self.calls: list[str] = []

    def post(self, path: str, body: dict[str, Any], key: str | None = None) -> tuple[int, Any]:
        self.calls.append(path)
        return (202, {"accepted": 1}) if path.endswith("/events") else (200, {"ok": True})


def test_heartbeats_continue_while_the_workspace_is_prepared(tmp_path, monkeypatch):
    """Internal review R12: a slow clone must not lose the lease (SPEC §5.1 heartbeat)."""
    from cc_runner import worker as w
    gw = OkGateway()
    claim = {"attempt_id": "a-2", "epoch": 1, "fencing_token": "t",
             "envelope": {"stage_kind": "dev", "allowed_repo": "local/p", "base_sha": "a" * 40,
                          "deadlines": {"heartbeat_s": 0.1, "lease_s": 5}}}
    args = argparse.Namespace(provider=str(FAKE), scenario="success", dialect="claude", grace_s=0.5, raw_dir=str(tmp_path),
                              barrier=None, fake_trace=None, fake_env=None)
    a = w.Attempt(gw, claim, args)
    monkeypatch.setattr(a, "prepare_workspace", lambda: (time.sleep(1.0), False)[1])
    a.run()
    beats = [p for p in gw.calls if p.endswith("/heartbeat")]
    assert len(beats) >= 3, f"no heartbeat while preparing the workspace: {gw.calls}"
