"""Each scheduler step gets its own transaction and failure log."""
from unittest.mock import MagicMock

import pytest
from cc_engine import workers


@pytest.mark.parametrize("failed", ["expire_leases", "watchdog", "wait_reasons", "reconcile_merges"])
def test_sweep_continues_after_step_failure(monkeypatch, caplog, failed):
    calls = []

    def step(name):
        def run(conn, *args):
            calls.append(name)
            if name == failed:
                raise RuntimeError("step failed")
        return run

    monkeypatch.setattr(workers, "tx", MagicMock())
    monkeypatch.setattr(workers.repos, "bootstrap_from_env", MagicMock())
    threads = MagicMock()
    monkeypatch.setattr(workers.threading, "Thread", threads)
    for module, name in [(workers.runner_gateway, "expire_leases"), (workers.runner_gateway, "watchdog"),
                         (workers.claim, "wait_reasons"), (workers.gitflow, "reconcile_merges")]:
        monkeypatch.setattr(module, name, step(name))
    workers.start(MagicMock(), MagicMock())
    sweep = next(call.kwargs["args"][2] for call in threads.call_args_list if call.kwargs["name"] == "lease-sweeper")
    sweep()
    assert calls == ["expire_leases", "watchdog", "wait_reasons", "reconcile_merges"]
    assert len(caplog.records) == 1
    assert failed in caplog.records[0].getMessage()
