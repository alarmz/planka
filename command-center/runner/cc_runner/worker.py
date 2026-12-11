"""Runner worker (SPEC §6.1): a real process that claims work for ONE agent identity, runs the provider CLI as a
child process group, streams normalized events, heartbeats, and reports the real exit status.

- Provider argv is a list (no shell); the runner token is never on the provider command line or in its env.
- Provider env is an allowlist; nothing credential-like is inherited.
- `finished` comes only from the process exit; the Engine decides success from exit code + provider result.
- If the Engine rejects the fence (409: lease lost), the provider process group is stopped.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any

from cc_runner import normalize

log = logging.getLogger("cc_runner")
ENV_ALLOW = ("PATH", "LANG", "LC_ALL", "TZ")
GRACE_S = 15
CURRENT: list[subprocess.Popen[str]] = []  # provider process of the running attempt (stopped on SIGTERM)


def now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


class LeaseLost(Exception):
    pass


class Gateway:
    def __init__(self, base: str, token: str) -> None:
        if not base.startswith(("http://", "https://")):
            raise ValueError("engine URL must be http(s)")
        self.base, self._token = base.rstrip("/") + "/api/v1", token

    def post(self, path: str, body: dict[str, Any], key: bool = False) -> tuple[int, Any]:
        headers = {"Authorization": f"Bearer {self._token}", "Content-Type": "application/json"}
        if key:
            headers["Idempotency-Key"] = f"runner-{uuid.uuid4()}"
        r = urllib.request.Request(self.base + path, data=json.dumps(body).encode(), method="POST", headers=headers)  # noqa: S310
        try:
            with urllib.request.urlopen(r, timeout=15) as resp:  # noqa: S310 - scheme checked in __init__
                raw = resp.read()
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                return e.code, json.loads(raw) if raw else None
            except ValueError:
                return e.code, None


class Attempt:
    def __init__(self, gw: Gateway, claim: dict[str, Any], args: argparse.Namespace) -> None:
        self.gw, self.c, self.a = gw, claim, args
        self.id, self.epoch, self.token = claim["attempt_id"], claim["epoch"], claim["fencing_token"]
        self.seq = 0
        self.lost = threading.Event()
        self.raw = Path(args.raw_dir) / f"{self.id}.jsonl"
        self.raw.parent.mkdir(parents=True, exist_ok=True, mode=0o700)

    def ctx(self) -> dict[str, Any]:
        return {"attempt_id": self.id, "epoch": self.epoch, "seq": self.seq, "raw_ref": f"raw:{self.id}:{self.seq}", "at": now()}

    def send(self, ev: dict[str, Any]) -> None:
        st = 0
        for _ in range(5):
            st, body = self.gw.post(f"/attempts/{self.id}/events", {"events": [ev]})
            if st == 202:
                self.seq += 1
                return
            if st == 409:
                self.lost.set()
                raise LeaseLost(str((body or {}).get("message")))
            time.sleep(1)
        raise RuntimeError(f"events rejected HTTP {st}")

    def heartbeat_loop(self, proc: subprocess.Popen[str]) -> None:
        while proc.poll() is None and not self.lost.is_set():
            time.sleep(self.c["envelope"]["deadlines"]["heartbeat_s"])
            st, _ = self.gw.post(f"/attempts/{self.id}/heartbeat", {"epoch": self.epoch, "fencing_token": self.token, "seq": self.seq})
            if st == 409:
                self.lost.set()

    def provider_cmd(self) -> list[str]:
        return [sys.executable, self.a.provider, "--scenario", self.a.scenario, "--dialect", self.a.dialect]

    def provider_env(self) -> dict[str, str]:
        env = {k: os.environ[k] for k in ENV_ALLOW if k in os.environ}
        env["HOME"] = str(self.raw.parent)  # no access to the runner's own HOME/credentials from the fixture
        if self.a.barrier:
            env["CC_FAKE_BARRIER"] = self.a.barrier
        if self.a.fake_trace:
            env["CC_FAKE_TRACE"] = self.a.fake_trace
        return env

    def run(self) -> None:
        start = {"attempt_id": self.id, "epoch": self.epoch, "seq": 0, "kind": "started", "at": now(),
                 "data": {"stage_kind": self.c["envelope"]["stage_kind"]}}
        self.send(start)  # ACK: LEASED -> RUNNING
        proc = subprocess.Popen(self.provider_cmd(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,  # noqa: S603
                                text=True, env=self.provider_env(), start_new_session=True, cwd=str(self.raw.parent))
        CURRENT[:] = [proc]
        threading.Thread(target=self.heartbeat_loop, args=(proc,), daemon=True).start()
        try:
            with self.raw.open("a", encoding="utf-8") as rawf:
                for line in proc.stdout or ():
                    line = line.rstrip("\n")
                    if not line.strip():
                        continue
                    rawf.write(json.dumps({"seq": self.seq, "line": normalize.redact(line)}) + "\n")
                    rawf.flush()
                    self.send(normalize.normalize_line(self.a.dialect, line, self.ctx()))
                    if self.lost.is_set():
                        break
        except LeaseLost:
            log.warning("attempt %s: lease lost, stopping provider", self.id)
        if self.lost.is_set():
            stop_group(proc)
            return
        rc = proc.wait()
        CURRENT.clear()
        self.send(normalize.finish_event(rc, {**self.ctx(), "raw_ref": None}))
        st, body = self.gw.post(f"/attempts/{self.id}/finish", {"epoch": self.epoch, "fencing_token": self.token, "exit_code": rc,
                                                                 "head_sha": None}, key=True)
        log.info("attempt %s finished rc=%s -> HTTP %s %s", self.id, rc, st, (body or {}).get("attempt_state"))


def stop_group(proc: subprocess.Popen[str]) -> None:
    """SIGTERM the provider's process group, then SIGKILL after the grace period (SPEC §5.1)."""
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        proc.wait(GRACE_S)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="cc_runner.worker")
    ap.add_argument("--engine-url", required=True)
    ap.add_argument("--agent-id", required=True)
    ap.add_argument("--token-file", required=True)
    ap.add_argument("--provider", required=True, help="provider CLI path (S1: tests/fixtures/fake_provider/fake_cli.py)")
    ap.add_argument("--scenario", default="success")
    ap.add_argument("--dialect", default="claude", choices=("claude", "codex"))
    ap.add_argument("--barrier")
    ap.add_argument("--fake-trace")
    ap.add_argument("--raw-dir", required=True)
    ap.add_argument("--poll-s", type=float, default=1.0)
    a = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    token = Path(a.token_file).read_text().strip()
    gw = Gateway(a.engine_url, token)
    stopping = threading.Event()

    def on_term(*_: object) -> None:  # stop the provider group too: never leave an orphaned provider behind
        stopping.set()
        for p in list(CURRENT):
            threading.Thread(target=stop_group, args=(p,), daemon=True).start()

    signal.signal(signal.SIGTERM, on_term)
    log.info("runner for agent %s started (provider dialect %s, scenario %s)", a.agent_id, a.dialect, a.scenario)
    while not stopping.is_set():
        try:
            st, body = gw.post("/runner/claim", {"agent_id": a.agent_id})
        except OSError as e:  # Engine down/restarting: keep polling
            log.warning("claim failed: %s", type(e).__name__)
            stopping.wait(a.poll_s)
            continue
        if st == 200 and body:
            log.info("claimed attempt %s epoch %s", body["attempt_id"], body["epoch"])
            try:
                Attempt(gw, body, a).run()
            except (LeaseLost, RuntimeError, OSError) as e:
                log.warning("attempt %s aborted: %s", body["attempt_id"], e)
            continue
        if st not in (204, 200):
            log.warning("claim HTTP %s %s", st, (body or {}).get("code") if isinstance(body, dict) else "")
        stopping.wait(a.poll_s)
    log.info("runner stopping")
    return 0


if __name__ == "__main__":
    sys.exit(main())
