"""Runner stop of the provider process tree (ADR-0011 §6, SPEC §5.1): SIGTERM → grace → SIGKILL, then confirm via /proc that
nothing of the provider's process group is left. TDD RED: stop_group must take a grace and report whether the tree is clear."""
from __future__ import annotations

import contextlib
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

FAKE = Path(__file__).resolve().parents[3] / "tests/fixtures/fake_provider/fake_cli.py"


def worker():
    from cc_runner import worker as w
    return w


def start(scenario: str, trace: Path) -> subprocess.Popen[str]:
    return subprocess.Popen([sys.executable, str(FAKE), "--scenario", scenario], stdout=subprocess.PIPE, text=True,
                            env={"PATH": "/usr/bin:/bin", "CC_FAKE_TRACE": str(trace)}, start_new_session=True)


def wait_trace(trace: Path, children: int) -> dict:
    for _ in range(100):
        if trace.exists():
            rec = json.loads(trace.read_text().splitlines()[0])
            if len(rec["children"]) >= children:
                return rec
        time.sleep(0.05)
    raise AssertionError("fixture never wrote its trace")


@pytest.mark.parametrize(("scenario", "children"), [("child_procs", 2), ("hang", 0), ("hang_ignore_term", 0)])
def test_stop_group_kills_whole_tree_and_confirms(tmp_path, scenario, children):
    trace = tmp_path / "t.jsonl"
    p = start(scenario, trace)
    try:
        rec = wait_trace(trace, children)
        time.sleep(0.3)  # let the grandchild of child_procs start
        assert worker().pg_members(rec["pgid"]), "precondition: the provider group is alive"
        t0 = time.monotonic()
        clear = worker().stop_group(p, grace_s=1.0)
        assert clear is True
        assert worker().pg_members(rec["pgid"]) == []
        assert time.monotonic() - t0 < 6, "SIGKILL after the grace, no long hang"
    finally:  # never leave fixture processes behind, whatever the code under test did
        with contextlib.suppress(ProcessLookupError):
            os.killpg(p.pid, signal.SIGKILL)
        p.wait(5)


def test_stop_group_on_an_already_exited_process_is_clear():
    p = subprocess.Popen([sys.executable, "-c", "pass"], start_new_session=True)
    p.wait()
    assert worker().stop_group(p, grace_s=0.5) is True


def test_pg_members_ignores_other_groups():
    assert worker().pg_members(2**22 + 12345) == []


class _Gw:
    def __init__(self, status: int) -> None:
        self.status = status

    def post(self, path, body, key=None):
        return self.status, {"code": "x", "message": "refused"}


def _attempt(tmp_path, status: int):
    import argparse
    w = worker()
    claim = {"attempt_id": "a1", "epoch": 1, "fencing_token": "t",
             "envelope": {"deadlines": {"heartbeat_s": 5, "lease_s": 60}, "stage_kind": "dev"}}
    args = argparse.Namespace(raw_dir=str(tmp_path), grace_s=1.0)
    return w.Attempt(_Gw(status), claim, args)


@pytest.mark.parametrize("status", [401, 403, 404, 409])
def test_engine_refusing_our_attempt_means_lease_lost(tmp_path, status):
    """A quarantined/revoked identity or a reclaimed lease: the worker must stop, never keep the provider running."""
    a = _attempt(tmp_path, status)
    with pytest.raises(worker().LeaseLost):
        a.call("/attempts/a1/heartbeat", {})
    assert a.lost.is_set()
