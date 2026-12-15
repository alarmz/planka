"""SPEC §3.2 / C1-004: sync status is live only if a full reconcile finished within live_window_s (30 s). Reading every bound
board one after another took ~50 s at 1352 boards, so a healthy Engine reported "資料可能過期". Board reads run concurrently;
any read error still fails the whole pass (no false "live")."""
from __future__ import annotations

import threading
import time
from typing import Any

import pytest
from cc_engine.adapters.planka.client import PlankaError
from cc_engine.adapters.planka.sync import PlankaSync


class SlowPlanka:
    def __init__(self, delay: float, fail: str | None = None) -> None:
        self.delay, self.fail, self.peak, self._now, self._lock = delay, fail, 0, 0, threading.Lock()

    def board(self, board_id: str) -> dict[str, Any]:
        with self._lock:
            self._now += 1
            self.peak = max(self.peak, self._now)
        try:
            time.sleep(self.delay)
            if board_id == self.fail:
                raise PlankaError(500, f"/api/boards/{board_id}")
            return {"included": {"cards": [{"id": f"c-{board_id}", "listId": "l"}]}}
        finally:
            with self._lock:
                self._now -= 1


def test_board_reads_run_concurrently_and_return_every_board():
    pk = SlowPlanka(0.2)
    s = PlankaSync("postgresql://unused", pk)  # type: ignore[arg-type]
    ids = [str(i) for i in range(16)]
    t0 = time.monotonic()
    got = s.read_boards(ids)
    took = time.monotonic() - t0
    assert set(got) == set(ids)
    assert got["3"]["c-3"]["listId"] == "l"
    assert pk.peak > 1, "reads overlap"
    assert took < 16 * 0.2 / 2, f"16 reads of 0.2 s took {took:.2f}s: not concurrent"


def test_a_failed_board_read_fails_the_pass():
    s = PlankaSync("postgresql://unused", SlowPlanka(0.01, fail="5"))  # type: ignore[arg-type]
    with pytest.raises(PlankaError):
        s.read_boards([str(i) for i in range(10)])
