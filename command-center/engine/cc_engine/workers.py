"""Background loops of the Engine process: outbox -> Planka projection, webhook inbox, reconcile, lease sweeper.
Each loop survives Planka/DB errors (logged, retried) and never holds a DB lock across a network call."""
from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable

from cc_engine.adapters.planka.sync import PlankaSync
from cc_engine.config import Settings
from cc_engine.db.conn import tx
from cc_engine.domain import events, gitflow, gitlab_flow, questions, repos, runner_gateway
from cc_engine.scheduler import claim

log = logging.getLogger("cc_engine.workers")


def _loop(name: str, every: float, fn: Callable[[], object], stop: threading.Event, on_error: Callable[[str], None] | None = None) -> None:
    while not stop.is_set():
        try:
            fn()
        except Exception as e:  # noqa: BLE001 - keep the loop alive; the error is logged and surfaced in sync status
            log.warning("%s failed: %s: %s", name, type(e).__name__, str(e)[:300])
            if on_error:
                try:
                    on_error(f"{name}: {type(e).__name__}")
                except Exception:  # noqa: BLE001, S110 - DB down too; nothing else to record
                    pass
        stop.wait(every)


def start(settings: Settings, sync: PlankaSync) -> threading.Event:
    stop = threading.Event()

    # ADR-0011 §2: the injected clock exists only where the stack says so; production starts with it switched off.
    with tx(settings.db_dsn) as conn:
        conn.execute("update engine.test_clock set enabled = %s where id = 1", [settings.test_clock])
    with tx(settings.db_dsn) as conn:   # ADR-0019 §2.1: the env-configured sandbox GitLab becomes the `sandbox` repo connection
        repos.bootstrap_from_env(conn)

    def sweep() -> None:  # separate transactions: one failing step never blocks the others
        steps: tuple[tuple[str, Callable[..., object], tuple[str, ...]], ...] = (
            ("expire_leases", runner_gateway.expire_leases, ("lease-sweeper",)),
            ("watchdog", runner_gateway.watchdog, ("watchdog",)),
            ("wait_reasons", claim.wait_reasons, ()),
            ("reconcile_merges", gitflow.reconcile_merges, ("merge-reconcile",)),
        )
        for name, step, args in steps:
            try:
                with tx(settings.db_dsn) as conn:
                    step(conn, *args)
            except Exception:
                log.exception("sweep step %s failed", name)

    def remind_questions() -> None:
        with tx(settings.db_dsn) as conn:
            questions.remind_due(conn, "question-reminders")

    def drain() -> None:  # projection and intents first, then reconcile
        sync.publish_outbox()
        sync.process_inbox()

    def sequencer() -> None:  # ADR-0012 §7: the only writer of outbox.stream_seq
        with tx(settings.db_dsn) as conn:
            events.sequence(conn)

    def gitlab() -> None:  # ADR-0018 §4: network to GitLab only here, never under a DB lock
        gitlab_flow.work(settings.db_dsn, gitflow.git_root())

    def notion_archiver() -> None:
        from cc_engine.domain import notion
        notion.work(settings)

    loops = [("notion_archiver", 1.0, notion_archiver, None), ("event-sequencer", 0.2, sequencer, None), ("gitlab", 2.0, gitlab, None),
             ("planka-drain", 0.5, drain, None), ("reconcile", settings.reconcile_every_s, sync.reconcile, sync.mark_error),
             ("lease-sweeper", 2.0, sweep, None), ("question-reminders", 15.0, remind_questions, None)]
    for name, every, fn, on_err in loops:
        threading.Thread(target=_loop, args=(name, every, fn, stop, on_err), name=name, daemon=True).start()
    return stop


def wait_db(dsn: str, timeout: float = 60) -> None:
    deadline = time.time() + timeout
    while True:
        try:
            with tx(dsn) as conn:
                conn.execute("select 1")
            return
        except Exception:
            if time.time() > deadline:
                raise
            time.sleep(1)
