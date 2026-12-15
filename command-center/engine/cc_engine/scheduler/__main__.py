"""`python -m cc_engine.scheduler tick --instance X [--start-at UNIX_NS]`: one independent scheduler pass (ADR-0010 §6).

Output (single JSON line): {"instance", "leased": [{task_id, attempt_id, agent_id, epoch}], "error": null}.
Fencing tokens are never printed; the runner obtains (a rotated) one through POST /runner/claim.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time

from cc_engine.db.conn import connect
from cc_engine.scheduler.claim import schedule


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="cc_engine.scheduler")
    sub = ap.add_subparsers(dest="cmd", required=True)
    t = sub.add_parser("tick")
    t.add_argument("--instance", required=True)
    t.add_argument("--start-at", type=int, default=0, help="unix ns; wait until then so several instances claim at the same instant")
    a = ap.parse_args(argv)
    dsn = os.environ["CC_ENGINE_DB_DSN"]
    conn = connect(dsn)  # connect before the barrier so every instance enters the claim at the same instant
    wait = a.start_at / 1e9 - time.time()
    if wait > 0:
        time.sleep(wait)
    try:
        with conn, conn.transaction():
            leased = schedule(conn, actor=f"scheduler:{a.instance}")
    except Exception as e:  # noqa: BLE001 - reported as JSON with a non-zero exit
        print(json.dumps({"instance": a.instance, "leased": [], "error": type(e).__name__}))
        return 1
    print(json.dumps({"instance": a.instance, "leased": [{k: x[k] for k in ("task_id", "attempt_id", "agent_id", "epoch")} for x in leased],
                      "error": None}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
