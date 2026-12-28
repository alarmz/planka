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


def test_dev_suggestion_instructions():  # FIX-E3 M5
    marker = '{"kind":"proposal","idea":"..."}'
    dev = live.prompt({}, {"stage_kind": "dev"})
    assert marker in dev and "human acceptance" in dev
    for stage in ("review", "validation", "plan"):
        assert marker not in live.prompt({}, {"stage_kind": stage})


@pytest.mark.parametrize("cmd", [
    'rg "TODO" src', "sed -n '1,200p' file", "grep 'git push' README", 'find . -name "*.md"',
    "git log | head", """bash -lc 'rg "TODO" src | head'""", 'cat "a b.md"', "git status 2>&1",
])
def test_allowed_read_commands(cmd):  # FIX-E3 M2/m9
    from cc_runner import plan

    assert not plan.blocked(json.dumps({"item": {"type": "command_execution", "command": cmd}}))


@pytest.mark.parametrize("cmd", ["git commit -m msg", "bash -lc 'git -C src push'", "echo x > file", "rm file", "sed -i s/x/y/ f"])
def test_explicit_writes(cmd, caplog):  # FIX-E3 M2/m9
    from cc_runner import plan

    assert plan.blocked(json.dumps({"item": {"type": "command_execution", "command": cmd}}))
    assert plan.blocked(json.dumps({"item": {"type": "file_change"}}))
    assert caplog.text.count("plan: blocked") == 2


@pytest.fixture
def planner(tmp_path):
    from unittest.mock import Mock

    a = Mock(id="A", repo=False, is_live=True, ws=tmp_path / "new", stop_reason=None)
    a.a.dialect = "codex"
    a.call.return_value = (200, {"idea": "try"})
    a.ctx.return_value = {"attempt_id": "A", "epoch": 1, "seq": 1, "at": "now", "raw_ref": "unused"}
    proc = a._start.return_value
    proc.pid = 99999999
    proc.wait.return_value = 0
    proc.stdout = [_message({"name": "ok"})]
    yield a
    if a.ws.exists():
        a.ws.chmod(0o700)


def _message(doc):
    return json.dumps({"type": "item.completed", "item": {"type": "agent_message", "text": json.dumps(doc, ensure_ascii=False)}})


def test_plan_success_during_silent_provider(planner, monkeypatch):  # FIX-E3 M1 M2 M3
    import threading

    from cc_runner import plan

    monkeypatch.setattr(plan, "PROGRESS_S", 0.01, raising=False)
    sent = threading.Event()
    planner.send.side_effect = lambda event: sent.set() if planner.send.call_count >= 2 else None
    doc = {"name": "ok", "content_markdown": "password: 至少 12 字元"}

    def stream():
        sent.wait(1)
        yield json.dumps({"item": {"type": "command_execution", "command": "grep foo src | head"}})
        yield _message(doc)

    planner._start.return_value.stdout = stream()
    plan.run(planner)
    assert sent.is_set()
    for call in planner.send.call_args_list:
        assert call.args[0] == {"attempt_id": "A", "epoch": 1, "seq": 1, "at": "now", "kind": "progress"}
    assert planner.call.call_args.args[1]["findings"] == [doc]


def test_plan_question(planner):  # FIX-E3 G7-R2
    from cc_runner import plan

    question = {"kind": "text", "prompt": "token: 由使用者輸入？", "requires_owner": True}
    planner._start.return_value.stdout = [_message({"question": question})]
    planner.send_question.return_value = None
    plan.run(planner)
    planner.send_question.assert_called_once_with(question)
    assert planner.call.call_args.args[1]["outcome"] == "needs_input"


def test_plan_mutation(planner, caplog):  # FIX-E3 G7-R10
    from cc_runner import plan

    def changed():
        planner.ws.chmod(0o700)
        (planner.ws / "new").write_text("change")
        yield _message({"name": "ok"})

    planner._start.return_value.stdout = changed()
    plan.run(planner)
    body = planner.call.call_args.args[1]
    assert body["failure_class"] == "permission_denied" and "findings" not in body
    assert "blocked workspace mutation" in caplog.text


@pytest.mark.parametrize("exc", ["LeaseLost", "Fenced"])
def test_recovery_tree_unclear(planner, exc):  # FIX-E3 m1
    from cc_runner import plan, worker

    planner.call.side_effect = [(200, {"idea": "try"}), getattr(worker, exc)("lost")]
    planner.wait_stopped.return_value = False
    plan.run(planner)
    planner.recover.assert_called_once_with(False)


def test_engine_already_failed_instructions(planner):  # FIX-E3 m7
    from cc_runner import plan

    planner.call.return_value = (200, {"stage_kind": "plan", "failure_class": "secret_detected"})
    plan.run(planner)
    planner._start.assert_not_called()
    assert planner.call.call_count == 1


def test_repo_metadata_change_rejected(planner, caplog):  # FIX-E3 G7-R10
    from cc_runner import plan, workspace

    planner.repo = True
    metadata = planner.ws / ".git"
    metadata.mkdir(parents=True)
    planner.ws_fp = workspace.fingerprint(planner.ws)

    def changed():
        (metadata / "config").write_text("[core]\nignorecase=true\n")
        yield _message({"name": "ok"})

    planner._start.return_value.stdout = changed()
    plan.run(planner)
    body = planner.call.call_args.args[1]
    assert body["failure_class"] == "permission_denied" and "findings" not in body
    assert "blocked workspace mutation" in caplog.text


def test_a_notion_key_in_model_output_is_masked_before_it_is_stored_or_sent():  # review P2-VB #2
    from cc_runner import normalize

    new = "ntn_" + "4" * 11 + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"
    old = "secret_" + "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hI6kL9nO2q"
    out = normalize.redact(f"用這把 {new} 或舊的 {old} 連線；欄位 secret_management_policy 不是金鑰")
    assert new not in out and old not in out and out.count("[REDACTED]") == 2
    assert "secret_management_policy" in out
