import json

import pytest
from cc_runner import live


def test_read_only(tmp_path, caplog):  # G7-R10 / G7-005
    from cc_runner import plan
    ws = tmp_path / "plan"
    plan.empty_workspace(ws)
    try:
        with pytest.raises(PermissionError):
            (ws / "unwanted").write_text("x")
        for dialect in ("claude", "codex"):
            cmd = live.command(dialect, "plan")
            assert "push" not in " ".join(cmd)
            assert ("read-only" if dialect == "codex" else "Read,Glob,Grep") in cmd
        for action in ["git push origin main", "touch unwanted"]:
            line = json.dumps({"type": "item.started", "item": {"type": "command_execution", "command": action}})
            assert plan.blocked(line)
        assert caplog.text.count("plan: blocked") == 2
    finally:
        ws.chmod(0o700)


def test_no_raw_secret(tmp_path, caplog):  # G7-R11
    from cc_runner import plan
    value = "glpat-" + "x" * 24
    with pytest.raises(ValueError, match="secret_detected"):
        plan.parse(json.dumps({"content_markdown": value}))
    assert value not in caplog.text
    assert not list(tmp_path.iterdir())


def test_suggest_event():  # G7-R9
    from unittest.mock import Mock

    from cc_runner import plan

    a = Mock(id="A", seq=2)
    a.ctx.return_value = {"attempt_id": "A", "epoch": 1, "seq": 2, "at": "now", "raw_ref": "unused"}
    a.call.return_value = (202, {})
    assert not plan.suggest(a, "ordinary dev message")
    assert plan.suggest(a, '{"kind":"proposal","idea":"A new project"}')
    assert a.call.call_args.args[0] == "/attempts/A/proposals"
    assert a.call.call_args.args[1]["event"]["data"] == {"idea": "A new project"}
    assert a.seq == 3


def test_codex_read_commands():  # G7-R10
    from cc_runner import plan

    line = json.dumps({"item": {"type": "command_execution", "command": "/bin/bash -lc 'cat README.md'"}})
    assert not plan.blocked(line)
    assert plan.blocked(line.replace("README.md", "README.md && git push"))


def test_stream_rejects_intermediate_secret(tmp_path, caplog):  # G7-R11
    from unittest.mock import Mock

    from cc_runner import plan

    a = Mock(id="A", repo=False, is_live=True, ws=tmp_path / "new", stop_reason=None)
    a.a.dialect = "codex"
    a.call.return_value = (200, {"idea": "try"})
    proc = a._start.return_value
    proc.pid = 99999999
    proc.wait.return_value = 0
    value = "glpat-" + "x" * 24
    proc.stdout = [json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": text}}) for text in [value, '{"name":"ok"}']]
    try:
        plan.run(a)
        body = a.call.call_args.args[1]
        assert body["failure_class"] == "secret_detected"
        assert "findings" not in body and value not in caplog.text
        assert not list(a.ws.iterdir())
    finally:
        a.ws.chmod(0o700)


def test_planning_prompt_includes_feedback():  # G7-R5
    text = live.prompt({"idea": "project", "feedback": "change focus"}, {"stage_kind": "plan"})
    assert "change focus" in text and "content_markdown" in text
