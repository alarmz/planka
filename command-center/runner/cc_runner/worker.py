"""Runner worker (SPEC §6.1, §5.1; ADR-0010 §2, ADR-0011 §6): a real process that claims work for ONE agent identity, runs
the provider CLI as a child process group, streams normalized events, heartbeats, and reports the real exit status.

- Provider argv is a list (no shell); the runner token is never on the provider command line or in its env.
- Provider env is an allowlist; nothing credential-like is inherited.
- `finished` comes only from the process exit; the Engine decides success from exit code + provider result.
- Stop (cancel / no progress / deadline, sent by the Engine as `control`): SIGTERM the provider group, grace, SIGKILL,
  then confirm through /proc that nothing of the group is left (`tree_clear`), and report it with the finish.
- Lease lost (409) or no contact with the Engine for `lease_s` (self-fencing): stop the provider group, then keep
  trying to deliver a recovery report; the Engine re-dispatches only after that confirmation.
- Repository (ADR-0013 §1): the Engine hands out a source bundle; the provider works in the runner's own workspace. A dev
  attempt returns its commits as a bundle + head SHA; review/validation get a read-only checkout of the exact candidate.
  The runner never holds a write credential for any repository.
"""
from __future__ import annotations

import argparse
import base64
import contextlib
import hashlib
import json
import logging
import os
import signal
import stat
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from cc_runner import live, normalize, plan, workspace

log = logging.getLogger("cc_runner")
ENV_ALLOW = ("PATH", "LANG", "LC_ALL", "TZ")
GRACE_S = 15.0
REPORT_FOR_S = 900.0  # keep trying to deliver a recovery report this long before giving up (the Engine keeps quarantine)
QUESTION_BYTES = 64 * 1024
QUESTION_PATH = ".cc/question.json"
CLARIFICATIONS_PATH = ".cc/clarifications.json"
PROTOCOL_PATHS = (QUESTION_PATH, CLARIFICATIONS_PATH)
CURRENT: list[subprocess.Popen[str]] = []  # provider process of the running attempt (stopped on SIGTERM)


def now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# The Engine refusing our own attempt (stale fence, identity revoked, attempt invisible) means we may not keep it running.
LOST_STATUS = frozenset({401, 403, 404, 409})


class LeaseLost(Exception):
    pass


class Fenced(Exception):
    """No successful contact with the Engine for lease_s: this worker must assume its lease is gone."""


def pg_members(pgid: int) -> list[int]:
    """Live (non-zombie) processes whose process group is `pgid`."""
    out = []
    for d in Path("/proc").iterdir():
        if not d.name.isdigit():
            continue
        try:
            stat = (d / "stat").read_text()
        except OSError:
            continue
        f = stat[stat.rindex(")") + 2:].split()
        if len(f) > 2 and int(f[2]) == pgid and f[0] != "Z":
            out.append(int(d.name))
    return out


def stop_group(proc: subprocess.Popen[str], grace_s: float = GRACE_S) -> bool:
    """SIGTERM the provider's process group, SIGKILL whatever is left after the grace period (SPEC §5.1).
    Returns True only if /proc shows nothing of the group alive afterwards."""
    pgid = proc.pid  # start_new_session=True: the provider leads its own group
    with contextlib.suppress(ProcessLookupError):
        os.killpg(pgid, signal.SIGTERM)
    end = time.monotonic() + grace_s
    while time.monotonic() < end:
        if proc.poll() is not None and not pg_members(pgid):
            break
        time.sleep(0.1)
    if pg_members(pgid) or proc.poll() is None:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(pgid, signal.SIGKILL)
    with contextlib.suppress(subprocess.TimeoutExpired):
        proc.wait(5)
    for _ in range(50):
        if not pg_members(pgid):
            return proc.poll() is not None
        time.sleep(0.1)
    return False


class Gateway:
    def __init__(self, base: str, token: str) -> None:
        if not base.startswith(("http://", "https://")):
            raise ValueError("engine URL must be http(s)")
        self.base, self._token = base.rstrip("/") + "/api/v1", token

    def post(self, path: str, body: dict[str, Any], key: str | None = None) -> tuple[int, Any]:
        """Raises OSError when the Engine cannot be reached (network down, partition, restart)."""
        headers = {"Authorization": f"Bearer {self._token}", "Content-Type": "application/json"}
        if key:
            headers["Idempotency-Key"] = key
        r = urllib.request.Request(self.base + path, data=json.dumps(body).encode(), method="POST", headers=headers)  # noqa: S310
        try:
            with urllib.request.urlopen(r, timeout=10) as resp:  # noqa: S310 - scheme checked in __init__
                raw = resp.read()
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                return e.code, json.loads(raw) if raw else None
            except ValueError:
                return e.code, None


def _reject_constant(value: str) -> None:
    raise ValueError(value)


def _feed(proc: subprocess.Popen[str], text: str) -> None:
    """Write the prompt to the provider's stdin and close it (in a thread: a large prompt must not block the reader)."""
    try:
        if proc.stdin is not None:
            proc.stdin.write(text)
            proc.stdin.close()
    except (OSError, ValueError):  # the provider exited first: its exit status says what happened
        pass


class Attempt:
    def __init__(self, gw: Gateway, claim: dict[str, Any], args: argparse.Namespace) -> None:
        self.gw, self.c, self.a = gw, claim, args
        self.id, self.epoch, self.token = claim["attempt_id"], claim["epoch"], claim["fencing_token"]
        d = claim["envelope"]["deadlines"]
        self.heartbeat_s, self.lease_s = float(d["heartbeat_s"]), float(d["lease_s"])
        self.seq = 0
        self.events: list[dict[str, Any]] = []
        self.last_text = ""
        self.lost = threading.Event()        # Engine said the lease is gone (409)
        self.fenced = threading.Event()      # we could not reach the Engine for lease_s
        self.done = threading.Event()
        self.stop_reason: str | None = None
        self.tree_clear: bool | None = None
        self._stop_lock = threading.Lock()
        self._stopping = False
        self.last_ok = time.monotonic()
        self.proc: subprocess.Popen[str] | None = None
        self.raw = Path(args.raw_dir) / f"{self.id}.jsonl"
        self.raw.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        env = claim["envelope"]
        self.stage = env.get("stage_kind", "dev")
        self.repo = str(env.get("allowed_repo", "")).startswith(("local/", "gitlab/"))  # ADR-0013 §1, ADR-0018 §4
        self.base_sha = env.get("base_sha")
        self.candidate_sha = env.get("candidate_sha")
        self.ws = Path(args.raw_dir) / "ws" / self.id
        self.ws_fp: str | None = None

    def ctx(self) -> dict[str, Any]:
        return {"attempt_id": self.id, "epoch": self.epoch, "seq": self.seq, "raw_ref": f"raw:{self.id}:{self.seq}", "at": now()}

    # ------------------------------------------------------------ Engine calls
    def _control(self, body: Any) -> None:
        ctl = body.get("control") if isinstance(body, dict) else None
        if isinstance(ctl, dict) and ctl.get("action") == "stop":
            self.request_stop(str(ctl.get("reason") or "cancel"))

    def call(self, path: str, body: dict[str, Any], key: str | None = None, *, retries_5xx: int | None = None) -> tuple[int, Any]:
        """POST with retry while the Engine is unreachable; self-fence after lease_s without contact."""
        while True:
            if self.fenced.is_set():
                raise Fenced(path)
            try:
                st, resp = self.gw.post(path, body, key)
            except OSError as e:
                if time.monotonic() - self.last_ok > self.lease_s:
                    self.self_fence(f"{path}: {type(e).__name__}")
                    raise Fenced(path) from e
                time.sleep(1)
                continue
            if st >= 500:  # the Engine answered but failed (e.g. its DB is down): that is not contact (review R1)
                if time.monotonic() - self.last_ok > self.lease_s:
                    self.self_fence(f"{path}: HTTP {st}")
                    raise Fenced(path)
                if retries_5xx is not None:
                    if retries_5xx == 0:
                        return st, resp
                    retries_5xx -= 1
                time.sleep(1)
                continue
            self.last_ok = time.monotonic()
            if st == 409 and path.endswith("/proposals") and isinstance(resp, dict) and resp.get("code") in ("proposal_limit", "owner_required"):
                return st, resp
            if st in LOST_STATUS:
                self.lost.set()
                raise LeaseLost(f"HTTP {st} " + str((resp or {}).get("message") if isinstance(resp, dict) else resp))
            self._control(resp)
            return st, resp

    def send(self, ev: dict[str, Any]) -> None:
        for _ in range(5):
            st, _ = self.call(f"/attempts/{self.id}/events", {"events": [ev], "fencing_token": self.token})
            if st == 202:
                self.seq += 1
                return
            time.sleep(1)
        raise RuntimeError("events rejected")

    def self_fence(self, why: str) -> None:
        if not self.fenced.is_set():
            log.warning("attempt %s: no contact with the Engine for %.0fs (%s): self-fencing", self.id, self.lease_s, why)
            self.fenced.set()
            self.request_stop(None)

    def request_stop(self, reason: str | None) -> None:
        with self._stop_lock:
            if reason and self.stop_reason is None:
                self.stop_reason = reason
                log.info("attempt %s: stop requested (%s)", self.id, reason)
            if self.tree_clear is not None or self.proc is None or self._stopping:
                return
            self._stopping = True
        proc = self.proc

        def _do() -> None:
            self.tree_clear = stop_group(proc, self.a.grace_s)
        threading.Thread(target=_do, daemon=True).start()

    def heartbeat_loop(self) -> None:
        while not self.done.wait(self.heartbeat_s):
            if self.lost.is_set() or self.fenced.is_set():
                return
            try:
                st, body = self.gw.post(f"/attempts/{self.id}/heartbeat", {"epoch": self.epoch, "fencing_token": self.token, "seq": self.seq})
            except OSError:
                if time.monotonic() - self.last_ok > self.lease_s:
                    self.self_fence("heartbeat")
                    return
                continue
            if st >= 500:  # not contact: self-fence once lease_s passed without a good answer (review R1)
                if time.monotonic() - self.last_ok > self.lease_s:
                    self.self_fence(f"heartbeat HTTP {st}")
                    return
                continue
            self.last_ok = time.monotonic()
            if st in LOST_STATUS:
                log.warning("attempt %s: heartbeat refused HTTP %s: lease gone, stopping provider", self.id, st)
                self.lost.set()
                self.request_stop(None)
                return
            self._control(body)

    # ------------------------------------------------------------ provider
    @property
    def is_live(self) -> bool:
        return getattr(self.a, "provider_kind", "fake") == "live"

    def provider_cmd(self) -> list[str]:
        if self.is_live:
            return live.command(self.a.dialect, self.stage)
        return [sys.executable, self.a.provider, "--scenario", self.a.scenario, "--dialect", self.a.dialect]

    def live_prompt(self) -> str | None:
        """The prompt of a live provider, built from the Engine's instructions; None when they cannot be had."""
        st, instr = self.call(f"/attempts/{self.id}/instructions", {"epoch": self.epoch, "fencing_token": self.token})
        if st != 200 or not isinstance(instr, dict):
            log.warning("attempt %s: instructions refused HTTP %s", self.id, st)
            return None
        return live.prompt(instr, self.c["envelope"])

    def provider_env(self) -> dict[str, str]:
        if self.is_live:
            return live.env()  # the account's own CLI login; nothing else of the runner's environment
        env = {k: os.environ[k] for k in ENV_ALLOW if k in os.environ}
        env["HOME"] = str(self.raw.parent)  # no access to the runner's own HOME/credentials from the fixture
        if self.a.barrier:
            env["CC_FAKE_BARRIER"] = self.a.barrier
        if self.a.fake_trace:
            env["CC_FAKE_TRACE"] = self.a.fake_trace
        for kv in self.a.fake_env or ():
            k, _, v = kv.partition("=")
            if k.startswith("CC_FAKE_"):
                env[k] = v
        return env

    def wait_stopped(self, proc: subprocess.Popen[str]) -> bool:
        self.request_stop(None)
        for _ in range(int((self.a.grace_s + 15) * 10)):
            if self.tree_clear is not None:
                return self.tree_clear
            time.sleep(0.1)
        return False

    def prepare_workspace(self) -> bool:
        """Source bundle from the Engine → own checkout (dev: base, writable; stages: candidate, read-only)."""
        st, src = self.call(f"/attempts/{self.id}/source", {"epoch": self.epoch, "fencing_token": self.token})
        want = self.base_sha if self.stage in ("dev", "plan") else self.candidate_sha
        if st != 200 or not isinstance(src, dict) or src.get("sha") != want:
            log.warning("attempt %s: source refused HTTP %s", self.id, st)
            return False
        try:
            data = base64.b64decode(src["bundle_b64"], validate=True)
            if hashlib.sha256(data).hexdigest() != src["bundle_sha256"]:
                return False
            workspace.prepare(data, want, self.ws, readonly=self.stage != "dev")
            self.ws_fp = workspace.fingerprint(self.ws)  # before the provider runs (internal review R3)
        except (workspace.WorkspaceError, ValueError, KeyError) as e:
            log.warning("attempt %s: workspace not prepared: %s", self.id, e)
            return False
        return True

    def prepare_question_files(self, cwd: Path) -> None:
        if (cwd / ".cc").is_symlink() or any(os.path.lexists(cwd / path) for path in PROTOCOL_PATHS):
            raise OSError("workspace already contains a reserved question path")
        if self.repo:
            exclude = cwd / ".git/info/exclude"
            exclude.parent.mkdir(exist_ok=True)
            with exclude.open("a", encoding="utf-8") as stream:
                stream.write("\n" + "".join(f"/{path}\n" for path in PROTOCOL_PATHS))
        answers = self.c["envelope"].get("clarifications")
        if answers:
            path = cwd / CLARIFICATIONS_PATH
            path.parent.mkdir(exist_ok=True)
            with path.open("x", encoding="utf-8") as stream:
                json.dump(answers, stream, ensure_ascii=False)

    def take_question(self, cwd: Path) -> dict[str, Any] | None:
        question_path = cwd / QUESTION_PATH
        if question_path.parent.is_symlink():
            raise OSError("reserved question directory is a symbolic link")
        payload = None
        if os.path.lexists(question_path):
            payload = {}
            try:
                info = question_path.lstat()
                if stat.S_ISREG(info.st_mode) and info.st_size <= QUESTION_BYTES:
                    fd = os.open(question_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                    with os.fdopen(fd, "rb") as stream:
                        info = os.fstat(fd)
                        if stat.S_ISREG(info.st_mode) and info.st_size <= QUESTION_BYTES:
                            raw = stream.read(QUESTION_BYTES + 1)
                            if len(raw) <= QUESTION_BYTES:
                                value = json.loads(raw.decode("utf-8"), parse_constant=_reject_constant)
                                if isinstance(value, dict):
                                    payload = value
            except (ValueError, OSError, RecursionError, MemoryError):
                pass  # Invalid question. Never collect a candidate for this attempt.
            try:
                question_path.unlink()
            except IsADirectoryError:
                question_path.rmdir()
        (cwd / CLARIFICATIONS_PATH).unlink(missing_ok=True)
        return payload

    def send_question(self, question: dict[str, Any]) -> str | None:
        """None when the Engine took the question, else why it did not."""
        event = {**self.ctx(), "kind": "question", "data": question}
        status, resp = self.call(f"/attempts/{self.id}/events", {"events": [event], "fencing_token": self.token}, retries_5xx=5)
        if status == 202:
            self.seq += 1
            return None
        why = normalize.redact(str(resp.get("message") or resp.get("code") or "")) if isinstance(resp, dict) else ""
        log.warning("attempt %s: question refused HTTP %s %s", self.id, status, why[:300])  # the reason, never the question text
        return why or f"refused (HTTP {status})"

    def _last_message(self) -> str:
        """The model's last message, whole: the message event holds only its first 2000 characters."""
        return self.last_text

    def _start(self, text_in: str | None, cwd: Path) -> subprocess.Popen[str]:
        # a fake provider never reads stdin; a live one reads its prompt there and nothing else (a pipe left open
        # would make `codex exec` wait forever, so it is always written and closed)
        proc = subprocess.Popen(self.provider_cmd(), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,  # noqa: S603
                                stdin=subprocess.PIPE if text_in is not None else subprocess.DEVNULL,
                                text=True, env=self.provider_env(), start_new_session=True, cwd=str(cwd))
        self.proc = proc
        CURRENT[:] = [proc]
        if text_in is not None:
            threading.Thread(target=_feed, args=(proc, text_in), daemon=True).start()
        return proc

    def _stream(self, proc: subprocess.Popen[str]) -> tuple[int, bool]:
        """Forward the provider's output until it exits: (exit code, whether its process group is gone)."""
        with self.raw.open("a", encoding="utf-8") as rawf:
            for line in proc.stdout or ():
                line = line.rstrip("\n")
                if not line.strip():
                    continue
                if self.stage == "dev" and (text := normalize.message_text(self.a.dialect, line)) and plan.suggest(self, text):
                    continue
                rawf.write(json.dumps({"seq": self.seq, "line": normalize.redact(line)}) + "\n")
                rawf.flush()
                ev = normalize.normalize_line(self.a.dialect, line, self.ctx())
                if ev.get("kind") == "message":
                    self.last_text = normalize.message_text(self.a.dialect, line) or ""
                self.events.append(ev)
                self.send(ev)
                if self.lost.is_set() or self.fenced.is_set():
                    break
        if self.lost.is_set() or self.fenced.is_set():
            raise LeaseLost("lease lost while streaming")
        rc = proc.wait()
        # whatever the provider left in its group is stopped too; the finish says whether that succeeded
        clear = self.wait_stopped(proc) if self.stop_reason else (stop_group(proc, self.a.grace_s) if pg_members(proc.pid) else True)
        return rc, clear

    def git_result(self, body: dict[str, Any], rc: int) -> None:
        """Hand the work back: dev = commits as a bundle; stages = which candidate was checked and whether it stayed untouched."""
        if self.stage == "dev":
            if rc == 0 and not self.stop_reason:
                if workspace.git(self.ws, "log", "--full-history", "-m", "--format=%H", f"{self.base_sha}..HEAD", "--", *PROTOCOL_PATHS):
                    body["failure_class"] = "evidence_missing"
                    return
                workspace.git(self.ws, "rm", "--cached", "-f", "--ignore-unmatch", "--", *PROTOCOL_PATHS)
                got = workspace.collect(self.ws, str(self.base_sha), message=f"cc: task {self.c['envelope']['task_id']} attempt {self.id}")
                if got:
                    head, bundle = got
                    body.update({"head_sha": head, "bundle_b64": base64.b64encode(bundle).decode(),
                                 "bundle_sha256": hashlib.sha256(bundle).hexdigest()})
        else:
            body["workspace_untouched"] = workspace.untouched(self.ws, str(self.candidate_sha), self.ws_fp)

    def run(self) -> None:
        start = {"attempt_id": self.id, "epoch": self.epoch, "seq": 0, "kind": "started", "at": now(),
                 "data": {"stage_kind": self.c["envelope"]["stage_kind"]}}
        self.send(start)  # ACK: LEASED -> RUNNING
        # heartbeats from the ACK on, so a slow workspace preparation keeps the lease (internal review R12)
        threading.Thread(target=self.heartbeat_loop, daemon=True).start()
        try:
            if self.repo and not self.prepare_workspace():
                body = {"epoch": self.epoch, "fencing_token": self.token, "exit_code": 1, "head_sha": None, "tree_clear": True,
                        "failure_class": "workspace_error"}
                st, _ = self.call(f"/attempts/{self.id}/finish", body, key=f"runner-finish-{self.id}")
                log.warning("attempt %s: no workspace -> finished as workspace_error (HTTP %s)", self.id, st)
                return
            if self.lost.is_set() or self.fenced.is_set():
                raise LeaseLost("lease lost while preparing the workspace")
            if self.stop_reason:  # stopped before anything ran: confirm at once, nothing to stop
                body = {"epoch": self.epoch, "fencing_token": self.token, "exit_code": 143, "head_sha": None, "tree_clear": True,
                        "failure_class": "canceled" if self.stop_reason == "cancel" else self.stop_reason}
                self.call(f"/attempts/{self.id}/finish", body, key=f"runner-finish-{self.id}")
                return
            if self.stage == "plan":
                plan.run(self)
                return
            self.run_provider()
        except (LeaseLost, Fenced) as e:  # lost before the provider started: nothing to stop
            log.warning("attempt %s: %s before the provider started", self.id, e)
            self.recover(True)
        finally:
            workspace.remove(self.ws)
            self.done.set()

    def run_provider(self) -> None:
        cwd = self.ws if self.repo or self.stage == "dev" else self.raw.parent
        if self.stage == "dev":
            try:
                if not self.repo:
                    cwd.mkdir(parents=True, exist_ok=False, mode=0o700)
                self.prepare_question_files(cwd)
            except OSError:
                self.call(f"/attempts/{self.id}/finish",
                          {"epoch": self.epoch, "fencing_token": self.token, "exit_code": 1, "head_sha": None,
                           "tree_clear": True, "failure_class": "workspace_error"}, key=f"runner-finish-{self.id}")
                return
        text_in = None
        if self.is_live:
            text_in = self.live_prompt()
            if text_in is None:
                self.call(f"/attempts/{self.id}/finish",
                          {"epoch": self.epoch, "fencing_token": self.token, "exit_code": 1, "head_sha": None,
                           "tree_clear": True, "failure_class": "workspace_error"}, key=f"runner-finish-{self.id}")
                return
            log.info("attempt %s: live provider %s", self.id, live.describe(self.a.dialect, self.stage))
        proc = self._start(text_in, cwd)
        try:
            repaired = False
            while True:
                rc, clear = self._stream(proc)
                body: dict[str, Any] = {"epoch": self.epoch, "fencing_token": self.token, "exit_code": rc, "head_sha": None,
                                        "tree_clear": clear}
                problem: str | None = None  # the form of the answer, when the Engine would refuse it for that alone
                if self.stage == "dev" and clear:
                    try:
                        question = self.take_question(cwd)
                    except OSError:
                        body["failure_class"] = "evidence_missing"
                    else:
                        if rc == 0 and not self.stop_reason and question is not None:
                            problem = self.send_question(question)
                            if problem is None:
                                body["outcome"] = "needs_input"
                            else:
                                body["failure_class"] = "evidence_missing"
                elif self.stage in ("review", "validation") and self.is_live:
                    problem = live.verdict_problem(self.stage, normalize.verdict_of(self.events), self.candidate_sha if self.repo else None)
                # ADR-0027 §8: a live model whose answer has the wrong form restates it once, in the same attempt
                if not (problem and self.is_live and text_in is not None and not repaired and rc == 0 and clear and not self.stop_reason):
                    break
                repaired = True
                log.info("attempt %s: one repair turn (%s)", self.id, problem[:200])
                proc = self._start(live.repair_prompt(self.stage, text_in, problem, self._last_message()), cwd)
            fin = normalize.finish_event(rc, {**self.ctx(), "raw_ref": None})
            fin["data"]["tree_clear"] = clear
            self.send(fin)
            if self.stop_reason:
                body["failure_class"] = "canceled" if self.stop_reason == "cancel" else self.stop_reason
            v = normalize.verdict_of(self.events)
            if v and self.c["envelope"].get("stage_kind") in ("review", "validation"):
                body["verdict"], body["findings"] = v["verdict"], v["findings"]
                if v.get("evidence_refs"):   # ADR-0018 §5 (SPEC §6.2 review schema)
                    body["evidence_refs"] = v["evidence_refs"]
                if self.repo:
                    body["candidate_sha"] = v.get("candidate_sha")
            if self.repo and clear and "outcome" not in body and "failure_class" not in body:
                try:
                    self.git_result(body, rc)
                except workspace.WorkspaceError as e:  # no bundle: the Engine records no_changes / evidence_missing
                    log.warning("attempt %s: git result not collected: %s", self.id, e)
            st, resp = self.call(f"/attempts/{self.id}/finish", body, key=f"runner-finish-{self.id}")
            log.info("attempt %s finished rc=%s tree_clear=%s -> HTTP %s %s", self.id, rc, clear, st, (resp or {}).get("attempt_state"))
        except (LeaseLost, Fenced) as e:
            log.warning("attempt %s: %s; stopping provider and reporting", self.id, e)
            self.recover(self.wait_stopped(proc))
        except Exception as e:  # noqa: BLE001 - anything else (events refused, git error...): never abandon a live provider (review R1)
            log.warning("attempt %s: %s: %s; stopping provider and reporting", self.id, type(e).__name__, e)
            self.request_stop(None)
            self.recover(self.wait_stopped(proc))
        finally:
            self.done.set()
            CURRENT.clear()

    def recover(self, clear: bool) -> None:
        """Deliver {stopped, tree_clear} for the old epoch until the Engine accepts it (lease already reclaimed)."""
        body = {"epoch": self.epoch, "fencing_token": self.token, "stopped": True, "tree_clear": clear}
        end = time.monotonic() + REPORT_FOR_S
        while time.monotonic() < end:
            try:
                st, resp = self.gw.post(f"/attempts/{self.id}/recovery-report", body, key=f"runner-recovery-{self.id}")
            except OSError:
                time.sleep(2)
                continue
            if st >= 500:  # Engine failing: keep the report pending (review R1)
                time.sleep(2)
                continue
            code = resp.get("code") if isinstance(resp, dict) else None
            if st == 200:
                log.info("attempt %s: recovery report accepted (tree_clear=%s)", self.id, clear)
                return
            if st == 409 and code == "lease_active":  # the Engine has not reclaimed the lease yet
                time.sleep(2)
                continue
            log.warning("attempt %s: recovery report refused HTTP %s %s", self.id, st, code)
            return
        log.warning("attempt %s: recovery report not delivered; the Engine keeps the attempt in recovery", self.id)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="cc_runner.worker")
    ap.add_argument("--engine-url", required=True)
    ap.add_argument("--agent-id", required=True)
    ap.add_argument("--token-file", required=True)
    ap.add_argument("--provider-kind", default="fake", choices=("fake", "live"),
                    help="live = the real claude/codex CLI of this Unix account (ADR-0027)")
    ap.add_argument("--provider", help="fake provider CLI path (tests/fixtures/fake_provider/fake_cli.py); not used with live")
    ap.add_argument("--scenario", default="success")
    ap.add_argument("--dialect", default="claude", choices=("claude", "codex"))
    ap.add_argument("--barrier")
    ap.add_argument("--fake-trace")
    ap.add_argument("--fake-env", action="append", help="CC_FAKE_*=value passed to the fake provider only")
    ap.add_argument("--grace-s", type=float, default=GRACE_S)
    ap.add_argument("--raw-dir", required=True)
    ap.add_argument("--poll-s", type=float, default=1.0)
    a = ap.parse_args(argv)
    if a.provider_kind == "fake" and not a.provider:
        ap.error("--provider is required with --provider-kind fake")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    token = Path(a.token_file).read_text().strip()
    gw = Gateway(a.engine_url, token)
    stopping = threading.Event()

    def on_term(*_: object) -> None:  # stop the provider group too: never leave an orphaned provider behind
        stopping.set()
        for p in list(CURRENT):
            threading.Thread(target=stop_group, args=(p, a.grace_s), daemon=True).start()

    signal.signal(signal.SIGTERM, on_term)
    log.info("runner for agent %s started (%s provider, dialect %s, scenario %s)", a.agent_id, a.provider_kind, a.dialect,
             a.scenario if a.provider_kind == "fake" else "-")
    while not stopping.is_set():
        try:
            st, body = gw.post("/runner/claim", {"agent_id": a.agent_id})
        except OSError as e:  # Engine down/restarting/partitioned: keep polling
            log.warning("claim failed: %s", type(e).__name__)
            stopping.wait(a.poll_s)
            continue
        if st == 200 and body:
            log.info("claimed attempt %s epoch %s", body["attempt_id"], body["epoch"])
            try:
                Attempt(gw, body, a).run()
            except (RuntimeError, OSError, LeaseLost, Fenced) as e:  # e.g. lease lost before the ACK: nothing was started
                log.warning("attempt %s aborted: %s", body["attempt_id"], type(e).__name__)
            continue
        if st not in (204, 200):
            log.warning("claim HTTP %s %s", st, (body or {}).get("code") if isinstance(body, dict) else "")
        stopping.wait(a.poll_s)
    log.info("runner stopping")
    return 0


if __name__ == "__main__":
    sys.exit(main())
