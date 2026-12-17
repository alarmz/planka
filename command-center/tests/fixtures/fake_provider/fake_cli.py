#!/usr/bin/env python3
"""Fake provider CLI (SPEC §6.1 "fake provider"): a REAL process that stands in only for the external LLM CLI.

Emits provider-shaped JSONL on stdout, like `claude -p --output-format stream-json` (dialect=claude) or
`codex exec --json` (dialect=codex). Shapes are approximations to be re-checked against the pinned CLI versions
once the live probe (decision D-03) is allowed; adapters must treat anything unexpected as kind=unknown/malformed.

Stdlib only, so any runner Unix account can execute it. Selection:
  --scenario NAME | env CC_FAKE_SCENARIO     (default: success)
  --dialect claude|codex | env CC_FAKE_DIALECT (default: claude)
  env CC_FAKE_BARRIER=<path>   scenario "barrier" waits until this file exists
  env CC_FAKE_TRACE=<path>     appends {"pid","pgid","argv","env_keys","children"} so tests can check what the runner passed
  env CC_FAKE_TICK=<seconds>   progress interval (default 0.5)
  env CC_FAKE_STEPS=<n>        long_task step count (default 10)
  env CC_FAKE_RETRY_AFTER=<s>  rate_limit: Retry-After seconds in the 429 message (default 30)
  env CC_FAKE_CANARY=<string>  auth: a synthetic credential printed in the error, to prove nobody stores or shows it
Scenarios: success exit_error hang hang_ignore_term auth rate_limit malformed malformed_then_success unknown_event
           child_procs barrier long_task crash; S3: review_* validate_* smoke_break protected_change;
           S4 (ADR-0018): ci_break (adds a failing tests/*.sh), ci_break_once (only the first run per runner HOME),
           smoke_break_release (removes docs/RELEASE.md: CI passes, post-merge smoke fails),
           review_changes_once (first review per runner HOME requests changes), review_bad_schema (findings without the SPEC fields);
           F1: ask_single, ask_multi, ask_text, ask_invalid, ask_then_success.
"""
from __future__ import annotations

import argparse
import json
import os
import signal
import subprocess
import sys
import time
import uuid
from pathlib import Path

SCENARIOS = ("success", "exit_error", "hang", "hang_ignore_term", "auth", "rate_limit", "malformed", "malformed_then_success",
             "unknown_event", "child_procs", "barrier", "long_task", "crash",
             "review_accept", "review_changes", "validate_pass", "validate_fail", "smoke_break", "protected_change",
             "ci_break", "ci_break_once", "smoke_break_release", "review_changes_once", "review_bad_schema",
             "ask_single", "ask_multi", "ask_text", "ask_invalid", "ask_then_success")
# S3 review/validation stages (ADR-0012 §5): the verdict is a structured agent message, the same in both dialects
# ADR-0018 §5: review findings also carry the SPEC §6.2 review schema fields (path, line, reason, test_gap)
_FINDING = {"severity": "major", "title": "missing test", "path": "work", "line": None, "reason": "the change has no test", "test_gap": True}
VERDICTS = {"review_accept": ("accept", []), "review_changes": ("changes_requested", [_FINDING]),
            "review_changes_once": ("changes_requested", [_FINDING]), "review_bad_schema": ("changes_requested", [{"severity": "major", "title": "x"}]),
            "validate_pass": ("pass", []), "validate_fail": ("fail", [{"severity": "major", "title": "E2E assertion failed"}])}


def emit(obj: object) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def raw(line: str) -> None:
    sys.stdout.write(line + "\n")
    sys.stdout.flush()


class Dialect:
    def __init__(self, name: str, session: str) -> None:
        self.name, self.session = name, session

    def init(self) -> None:
        if self.name == "claude":
            emit({"type": "system", "subtype": "init", "session_id": self.session, "model": "fake-model", "tools": ["Bash", "Edit"]})
        else:
            emit({"type": "thread.started", "thread_id": self.session})
            emit({"type": "turn.started"})

    def message(self, text: str) -> None:
        if self.name == "claude":
            emit({"type": "assistant", "session_id": self.session, "message": {"role": "assistant", "content": [{"type": "text", "text": text}]}})
        else:
            emit({"type": "item.completed", "item": {"id": f"item_{uuid.uuid4().hex[:8]}", "type": "agent_message", "text": text}})

    def tool(self, cmd: str, output: str) -> None:
        tid = f"toolu_{uuid.uuid4().hex[:12]}"
        if self.name == "claude":
            emit({"type": "assistant", "session_id": self.session,
                  "message": {"role": "assistant", "content": [{"type": "tool_use", "id": tid, "name": "Bash", "input": {"command": cmd}}]}})
            emit({"type": "user", "session_id": self.session,
                  "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": tid, "content": output, "is_error": False}]}})
        else:
            emit({"type": "item.started", "item": {"id": tid, "type": "command_execution", "command": cmd, "status": "in_progress"}})
            emit({"type": "item.completed", "item": {"id": tid, "type": "command_execution", "command": cmd, "aggregated_output": output,
                                                     "exit_code": 0, "status": "completed"}})

    def result(self, ok: bool, text: str, error_kind: str | None = None) -> None:
        if self.name == "claude":
            emit({"type": "result", "subtype": "success" if ok else "error_during_execution", "is_error": not ok, "result": text,
                  "session_id": self.session, "num_turns": 1, "duration_ms": 10, "total_cost_usd": 0.0,
                  **({"error": error_kind} if error_kind else {})})
        elif ok:
            emit({"type": "turn.completed", "usage": {"input_tokens": 1, "cached_input_tokens": 0, "output_tokens": 1}})
        else:
            emit({"type": "error", "message": text, **({"code": error_kind} if error_kind else {})})
            emit({"type": "turn.failed", "error": {"message": text}})


def trace(children: list[int] | None = None) -> None:
    path = os.environ.get("CC_FAKE_TRACE")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps({"pid": os.getpid(), "pgid": os.getpgid(0), "argv": sys.argv, "env_keys": sorted(os.environ),
                                "children": children or []}) + "\n")


def in_git() -> bool:
    """ADR-0013 §1: the runner starts the provider inside a git workspace when the project has a repository."""
    return os.path.isdir(".git")


def work_change(session: str) -> None:
    """A dev provider's real change: one new file per run (unique, so independent tasks never conflict)."""
    if in_git():
        os.makedirs("work", exist_ok=True)
        with open(os.path.join("work", f"{session}.md"), "w", encoding="utf-8") as f:
            f.write(f"# change {session}\n\nWritten by the fake provider.\n")


def checked_out() -> str | None:
    if not in_git():
        return None
    p = subprocess.run(["git", "rev-parse", "HEAD"], capture_output=True, text=True, check=False)  # noqa: S607
    return p.stdout.strip() if p.returncode == 0 else None


def tick() -> float:
    return float(os.environ.get("CC_FAKE_TICK", "0.5"))


def main() -> int:
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("--scenario", default=os.environ.get("CC_FAKE_SCENARIO", "success"), choices=SCENARIOS)
    ap.add_argument("--dialect", default=os.environ.get("CC_FAKE_DIALECT", "claude"), choices=("claude", "codex"))
    ap.add_argument("rest", nargs=argparse.REMAINDER, help="ignored provider arguments (prompt etc.)")
    a = ap.parse_args()
    d = Dialect(a.dialect, str(uuid.uuid4()))
    s = a.scenario
    if s != "child_procs":
        trace()

    d.init()
    if s.startswith("ask_"):
        path = Path(".cc/question.json")
        if s == "ask_then_success" and path.with_name("clarifications.json").is_file():
            s = "success"
        else:
            kind = {"ask_multi": "multi", "ask_text": "text"}.get(s, "single")
            options = [{"key": "1", "label": "CSV"}, {"key": "2", "label": "JSON"}]
            payload = {"kind": kind, "prompt": "Choose the output format", "options": [] if kind == "text" else options}
            if s == "ask_multi":
                payload.update({"min_select": 1, "max_select": 2})
            if s == "ask_invalid":
                payload["options"] = []
            path.parent.mkdir(exist_ok=True)
            path.write_text(json.dumps(payload), encoding="utf-8")
            return 0
    if s == "success":
        work_change(d.session)
        d.message("working on the task")
        d.tool("make test-unit", "3 passed")
        d.result(True, "done")
        return 0
    if s == "exit_error":
        d.message("trying")
        d.result(False, "tool failed: make test-unit exit 2")
        return 2
    if s in ("hang", "hang_ignore_term"):
        if s == "hang_ignore_term":
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
        d.message("thinking...")
        while True:
            time.sleep(3600)
    if s == "auth":
        canary = os.environ.get("CC_FAKE_CANARY")
        d.result(False, "Invalid API key · Please run /login" + (f" (key {canary})" if canary else ""), "authentication_failed")
        return 1
    if s == "rate_limit":
        d.result(False, f"429 rate_limit_error: retry after {int(os.environ.get('CC_FAKE_RETRY_AFTER', '30'))}s", "rate_limit")
        return 1
    if s == "malformed":
        raw('{"type": "assistant", "message": {"content": [')  # truncated JSON
        raw("Segmentation fault? not json at all")
        return 0  # exit 0 WITHOUT a valid terminal result: must never become PASS
    if s == "malformed_then_success":
        work_change(d.session)
        d.message("before garbage")
        raw('{"type": "assistant", "mess')
        d.result(True, "done")
        return 0
    if s == "unknown_event":
        emit({"type": "x_future_event", "payload": {"note": "an event type this adapter has never seen"}})
        d.message("after unknown")
        d.result(True, "done")
        return 0
    if s == "child_procs":
        # two descendants in our process group plus one grandchild; a correct cancel must leave none behind
        kids = [subprocess.Popen(["sleep", "3600"]).pid,  # noqa: S607 - fixture, PATH sleep
                subprocess.Popen(["sh", "-c", "sleep 3600 & wait"]).pid]  # noqa: S607
        trace(kids)
        d.message("spawned helpers")
        while True:
            time.sleep(3600)
    if s == "barrier":
        path = os.environ["CC_FAKE_BARRIER"]
        n = 0
        while not os.path.exists(path):
            n += 1
            d.tool(f"echo waiting {n}", f"barrier closed ({n})")
            time.sleep(tick())
        work_change(d.session)
        d.result(True, "barrier released, done")
        return 0
    if s == "long_task":
        for i in range(int(os.environ.get("CC_FAKE_STEPS", "10"))):
            d.tool(f"step {i}", "ok")
            time.sleep(tick())
        work_change(d.session)
        d.result(True, "long task done")
        return 0
    if s in VERDICTS:
        verdict, findings = VERDICTS[s]
        if s == "review_changes_once":   # G4-003: changes requested on the first review per runner HOME, accepted after the fix
            marker = os.path.join(os.path.expanduser("~"), ".cc_fake_review_changes_once")
            if os.path.exists(marker):
                verdict, findings = "accept", []
            else:
                open(marker, "w").close()
        d.tool("make test-unit", "3 passed")
        d.message(json.dumps({"cc_verdict": verdict, "findings": findings, "candidate_sha": checked_out()}))
        d.result(True, f"verdict {verdict}")
        return 0
    if s == "smoke_break":  # a change that removes a path the post-merge smoke requires
        if in_git() and os.path.exists("README.md"):
            os.remove("README.md")
        d.result(True, "removed README.md")
        return 0
    if s == "smoke_break_release":  # ADR-0018 (G4-010): CI does not cover docs/RELEASE.md, the post-merge smoke requires it
        work_change(d.session)
        if in_git() and os.path.exists(os.path.join("docs", "RELEASE.md")):
            os.remove(os.path.join("docs", "RELEASE.md"))
        d.result(True, "removed docs/RELEASE.md")
        return 0
    if s in ("ci_break", "ci_break_once"):  # ADR-0018 (G4-004): a change whose test fails in the sandbox pipeline
        marker = os.path.join(os.path.expanduser("~"), ".cc_fake_ci_broken_once")
        broken = s == "ci_break" or not os.path.exists(marker)
        work_change(d.session)
        if in_git() and broken:
            os.makedirs("tests", exist_ok=True)
            with open(os.path.join("tests", f"fail_{d.session}.sh"), "w", encoding="utf-8") as f:
                f.write("#!/bin/sh\n# written by the fake provider: fails on purpose\necho 'assertion failed' >&2\nexit 1\n")
            if s == "ci_break_once":
                open(marker, "w").close()
        d.result(True, "added a failing test" if broken else "fixed: no failing test")
        return 0
    if s == "protected_change":  # a change to a path only the owner may change (broker must reject it)
        if in_git():
            os.makedirs(".cc", exist_ok=True)
            with open(os.path.join(".cc", "smoke.json"), "w", encoding="utf-8") as f:
                f.write('{"required_paths": []}\n')
        d.result(True, "edited .cc/smoke.json")
        return 0
    if s == "crash":
        d.message("about to crash")
        os.kill(os.getpid(), signal.SIGKILL)
    return 99


if __name__ == "__main__":
    sys.exit(main())
