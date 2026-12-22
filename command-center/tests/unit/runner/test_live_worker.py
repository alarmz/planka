"""ADR-0027: the runner starts the real CLI of its account for a live attempt. A stub `claude` / `codex` on PATH stands in
for the real one; everything else is the real runner code."""
from __future__ import annotations

import argparse
import json
import os
import stat
from pathlib import Path
from typing import Any

import pytest
from cc_runner import worker as w

STUB = """#!/usr/bin/env python3
import json, os, sys
out = os.environ["HOME"] + "/stub-record.json"
prompt = sys.stdin.read()
json.dump({"argv": sys.argv[1:], "prompt": prompt, "cwd": os.getcwd(), "env": sorted(os.environ)}, open(out, "w"))
open("work.txt", "w").write("changed by the stub\\n")
for line in %(lines)s:
    print(json.dumps(line), flush=True)
"""
CLAUDE_LINES = [{"type": "system", "subtype": "init", "session_id": "s"},
                {"type": "assistant", "message": {"content": [{"type": "text", "text": "done"}]}},
                {"type": "result", "subtype": "success", "is_error": False}]
CODEX_LINES = [{"type": "thread.started", "thread_id": "s"}, {"type": "item.completed", "item": {"type": "agent_message", "text": "done"}},
               {"type": "turn.completed"}]


class Gateway:
    def __init__(self, instructions_status: int = 200) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.instructions_status = instructions_status

    def post(self, path: str, body: dict[str, Any], key: str | None = None) -> tuple[int, Any]:
        self.calls.append((path, body))
        if path.endswith("/instructions"):
            return self.instructions_status, {"task_id": "t-1", "title": "匯出月報表", "project": "報表", "requirement_ids": [],
                                              "spec": None, "rework": None, "clarifications": [], "ci_failure": None}
        if path.endswith("/events"):
            return 202, {}
        return 200, {"attempt_state": "succeeded"}

    def finish(self) -> dict[str, Any]:
        return next(b for p, b in self.calls if p.endswith("/finish"))


def run(tmp: Path, monkeypatch, dialect: str, gw: Gateway) -> dict[str, Any] | None:
    home, bindir = tmp / "home", tmp / "bin"
    home.mkdir()
    bindir.mkdir()
    exe = bindir / dialect
    exe.write_text(STUB % {"lines": repr(CLAUDE_LINES if dialect == "claude" else CODEX_LINES)})
    exe.chmod(exe.stat().st_mode | stat.S_IXUSR)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("PATH", f"{bindir}:{os.environ['PATH']}")
    monkeypatch.setenv("CC_WEBHOOK_TOKEN", "must-not-reach-the-provider")
    claim = {"attempt_id": "a-1", "epoch": 1, "fencing_token": "t",
             "envelope": {"task_id": "t-1", "stage_kind": "dev", "deadlines": {"heartbeat_s": 5, "lease_s": 60}}}
    args = argparse.Namespace(provider=None, provider_kind="live", scenario="success", dialect=dialect, grace_s=1.0,
                              raw_dir=str(tmp / "raw"), barrier=None, fake_trace=None, fake_env=None)
    w.Attempt(gw, claim, args).run()
    rec = home / "stub-record.json"
    return json.loads(rec.read_text()) if rec.exists() else None


@pytest.mark.parametrize("dialect", ["claude", "codex"])
def test_live_attempt_runs_the_account_cli_with_the_prompt_on_stdin(tmp_path, monkeypatch, dialect):
    gw = Gateway()
    rec = run(tmp_path, monkeypatch, dialect, gw)
    assert rec is not None, "the CLI of the account was started"
    assert "匯出月報表" in rec["prompt"] and "# Rules" in rec["prompt"]
    assert not any("匯出月報表" in a for a in rec["argv"]), "the prompt is not on the command line"
    assert "HOME" in rec["env"] and "CC_WEBHOOK_TOKEN" not in rec["env"]
    assert rec["cwd"].endswith("/ws/a-1"), "the provider works in the attempt's own workspace"
    fin = gw.finish()
    assert fin["exit_code"] == 0 and "failure_class" not in fin


def test_no_instructions_means_no_provider_and_a_recorded_failure(tmp_path, monkeypatch):
    gw = Gateway(instructions_status=422)  # 409 is "lease lost" and takes the recovery path instead
    assert run(tmp_path, monkeypatch, "claude", gw) is None, "nothing is started without the task text"
    assert gw.finish()["failure_class"] == "workspace_error"
