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


# ---- one repair turn (ADR-0027 §8): the answer was right, its form was not ----
REPAIR_STUB = """#!/usr/bin/env python3
import json, os, sys
count_file = os.environ["HOME"] + "/calls"
n = int(open(count_file).read()) + 1 if os.path.exists(count_file) else 1
open(count_file, "w").write(str(n))
prompt = sys.stdin.read()
open(os.environ["HOME"] + f"/prompt-{n}.txt", "w").write(prompt)
texts = %(texts)s
text = texts[min(n, len(texts)) - 1]
questions = %(questions)s
if questions:
    os.makedirs(".cc", exist_ok=True)
    open(".cc/question.json", "w").write(json.dumps(questions[min(n, len(questions)) - 1]))
print(json.dumps({"type": "system", "subtype": "init", "session_id": "s"}), flush=True)
print(json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}), flush=True)
print(json.dumps({"type": "result", "subtype": "success", "is_error": False}), flush=True)
"""
SHA = "c" * 40
GOOD = json.dumps({"cc_verdict": "accept", "candidate_sha": SHA, "findings": [], "evidence_refs": []})
BAD = json.dumps({"cc_verdict": "changes_requested", "candidate_sha": SHA, "evidence_refs": [],
                  "findings": [{"severity": "blocker", "title": "t", "path": "a.sh", "line": 1, "reason": "r", "test_gap": False}]})


class RepairGateway(Gateway):
    """Refuses the first question event the way the Engine does (HTTP 422 with the reason)."""

    def __init__(self, refuse_questions: int = 0) -> None:
        super().__init__()
        self.refuse_questions = refuse_questions

    def post(self, path, body, key=None):
        if path.endswith("/events") and body["events"][0]["kind"] == "question" and self.refuse_questions > 0:
            self.refuse_questions -= 1
            self.calls.append((path, body))
            return 422, {"code": "validation_error", "message": "option 1 must have key 1 as a string"}
        return super().post(path, body, key)


def run_repair(tmp: Path, monkeypatch, stage: str, texts, gw, questions=()) -> tuple[int, Path]:
    home, bindir = tmp / "home", tmp / "bin"
    home.mkdir()
    bindir.mkdir()
    exe = bindir / "claude"
    exe.write_text(REPAIR_STUB % {"texts": repr(list(texts)), "questions": repr(list(questions))})
    exe.chmod(exe.stat().st_mode | stat.S_IXUSR)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("PATH", f"{bindir}:{os.environ['PATH']}")
    claim = {"attempt_id": "a-1", "epoch": 1, "fencing_token": "t",
             "envelope": {"task_id": "t-1", "stage_kind": stage, "candidate_sha": SHA, "deadlines": {"heartbeat_s": 5, "lease_s": 60}}}
    args = argparse.Namespace(provider=None, provider_kind="live", scenario="success", dialect="claude", grace_s=1.0,
                              raw_dir=str(tmp / "raw"), barrier=None, fake_trace=None, fake_env=None)
    w.Attempt(gw, claim, args).run()
    return int((home / "calls").read_text()), home


def test_a_verdict_in_the_wrong_form_gets_one_repair_turn(tmp_path, monkeypatch):
    gw = Gateway()
    calls, home = run_repair(tmp_path, monkeypatch, "review", [BAD, GOOD], gw)
    assert calls == 2
    second = (home / "prompt-2.txt").read_text()
    assert "severity" in second and "blocker" in second, "the repair prompt names the problem and shows the old answer"
    fin = gw.finish()
    assert fin["verdict"] == "accept" and fin["exit_code"] == 0
    kinds = [e["kind"] for p, b in gw.calls if p.endswith("/events") for e in b["events"]]
    assert kinds.count("finished") == 1 and kinds[-1] == "finished", "one attempt, one finished event"


def test_a_good_verdict_is_never_asked_again(tmp_path, monkeypatch):
    gw = Gateway()
    calls, _ = run_repair(tmp_path, monkeypatch, "review", [GOOD, BAD], gw)
    assert calls == 1 and gw.finish()["verdict"] == "accept"


def test_only_one_repair_turn_then_the_engine_decides(tmp_path, monkeypatch):
    gw = Gateway()
    calls, _ = run_repair(tmp_path, monkeypatch, "review", ["no json at all", "still no json"], gw)
    assert calls == 2 and "verdict" not in gw.finish()


def test_a_refused_question_gets_one_repair_turn(tmp_path, monkeypatch):
    bad = {"kind": "single", "prompt": "格式？", "options": [{"key": "a", "label": "CSV"}, {"key": "b", "label": "JSON"}]}
    good = {"kind": "single", "prompt": "格式？", "options": [{"key": "1", "label": "CSV"}, {"key": "2", "label": "JSON"}]}
    gw = RepairGateway(refuse_questions=1)
    calls, home = run_repair(tmp_path, monkeypatch, "dev", ["asked", "asked again"], gw, questions=[bad, good])
    assert calls == 2 and "option 1 must have key 1" in (home / "prompt-2.txt").read_text()
    fin = gw.finish()
    assert fin.get("outcome") == "needs_input" and "failure_class" not in fin


def test_the_repair_turn_gets_a_long_previous_answer_whole(tmp_path, monkeypatch):
    """PR #11 review: the message event keeps 2000 characters; the model that restates its verdict needs all of it."""
    bad = json.dumps({"cc_verdict": "changes_requested", "candidate_sha": SHA, "evidence_refs": [], "findings": [
        {"severity": "major", "title": "one", "path": "a.sh", "line": 1, "reason": "r" * 2500, "test_gap": False},
        {"severity": "blocker", "title": "SECOND-FINDING-MARKER", "path": "b.sh", "line": 2, "reason": "s", "test_gap": False}]})
    gw = Gateway()
    calls, home = run_repair(tmp_path, monkeypatch, "review", [bad, GOOD], gw)
    assert calls == 2
    assert "SECOND-FINDING-MARKER" in (home / "prompt-2.txt").read_text()
