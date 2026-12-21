import argparse
import json
import os
import sys
from unittest.mock import Mock

import pytest
from cc_runner import worker
from cc_runner.workspace import git


@pytest.fixture
def attempt(tmp_path, monkeypatch):
    monkeypatch.setattr(worker.time, "sleep", lambda _: None)
    claim = {"attempt_id": "a", "epoch": 1, "fencing_token": "test", "envelope": {
        "task_id": "t", "deadlines": {"heartbeat_s": 5, "lease_s": 60}}}
    return worker.Attempt(Mock(), claim, argparse.Namespace(raw_dir=tmp_path, grace_s=1))


@pytest.fixture
def path(tmp_path):
    p = tmp_path / ".cc/question.json"
    p.parent.mkdir()
    return p


@pytest.mark.parametrize("raw", [b'{"a":NaN}', b'{"a":Infinity}', b'{"a":-Infinity}', b'[]', b'"x"', b'\xff',
                                 b'{', b'{"a":"\0"}', b'[' * 10000, b'{"a":1}'.ljust(65537)], ids=lambda raw: str(raw[:16]))
def test_invalid_file(attempt, tmp_path, path, raw):
    path.write_bytes(raw)
    assert attempt.take_question(tmp_path) == {}
    assert not path.exists()


def test_memory_error(attempt, tmp_path, path, monkeypatch):
    path.write_text("{}")
    monkeypatch.setattr(json, "loads", Mock(side_effect=MemoryError))
    assert attempt.take_question(tmp_path) == {}
    assert not path.exists()


@pytest.mark.parametrize("kind", ["symlink", "fifo", "directory"])
def test_nonregular(attempt, tmp_path, path, kind):
    target = tmp_path / "target"
    target.write_text('{"a":1}')
    if kind == "symlink":
        path.symlink_to(target)
    elif kind == "fifo":
        os.mkfifo(path)
    else:
        path.mkdir()
    assert attempt.take_question(tmp_path) == {}
    assert not os.path.lexists(path)
    assert target.read_text() == '{"a":1}'


def test_symlink_parent(attempt, tmp_path):
    (tmp_path / ".cc").symlink_to(tmp_path)
    with pytest.raises(OSError):
        attempt.prepare_question_files(tmp_path)
    with pytest.raises(OSError):
        attempt.take_question(tmp_path)


@pytest.mark.parametrize("reserved", worker.PROTOCOL_PATHS)
def test_reserved(attempt, tmp_path, path, reserved):
    (tmp_path / reserved).touch()
    with pytest.raises(OSError):
        attempt.prepare_question_files(tmp_path)


def test_protocol_roundtrip(attempt, tmp_path, path):
    attempt.prepare_question_files(tmp_path)
    assert not (tmp_path / worker.CLARIFICATIONS_PATH).exists()
    assert attempt.take_question(tmp_path) is None
    answers = [{"text": "中文"}]
    attempt.c["envelope"]["clarifications"] = answers
    attempt.prepare_question_files(tmp_path)
    notes = tmp_path / worker.CLARIFICATIONS_PATH
    assert json.loads(notes.read_text()) == answers
    path.write_bytes(b'{"a":1}'.ljust(65536))
    assert attempt.take_question(tmp_path) == {"a": 1}
    assert not notes.exists() and not path.exists()


@pytest.mark.parametrize("status", [202, 409, 422, 503])
def test_send_question(attempt, status):
    attempt.gw.post.side_effect = [(status, {})] * 6 + [(202, {})]
    if status == 409:
        with pytest.raises(worker.LeaseLost):
            attempt.send_question({})
        assert attempt.lost.is_set()
    else:
        attempt.send_question({})
        assert attempt.seq == int(status == 202)
    assert attempt.gw.post.call_count == (6 if status == 503 else 1)


@pytest.mark.parametrize(("rc", "stop", "expected"), [(0, None, 6), (1, None, 0), (0, "cancel", 0)])
def test_finish_on_question_failure(attempt, monkeypatch, rc, stop, expected):
    calls = []

    def post(url, body, key=None):
        calls.append((url, body))
        if url.endswith("/finish"):
            return 200, {}
        if body["events"][0]["kind"] == "question" and len(calls) <= 6:
            return 500, {}
        return 202, {}

    attempt.gw.post.side_effect = post
    attempt.stop_reason = stop
    script = "import os; os.mkdir('.cc'); open('.cc/question.json','w').write('{}'); exit(" + str(rc) + ")"
    monkeypatch.setattr(attempt, "provider_cmd", lambda: [sys.executable, "-c", script])
    monkeypatch.setattr(attempt, "provider_env", dict)
    attempt.run_provider()
    assert calls[-1][0].endswith("/finish")
    assert [b["events"][0]["kind"] for _, b in calls[:-1]] == ["question"] * expected + ["finished"]
    assert "outcome" not in calls[-1][1]
    if expected:
        assert calls[-1][1]["failure_class"] == "evidence_missing"


@pytest.mark.parametrize("reserved", worker.PROTOCOL_PATHS)
@pytest.mark.parametrize("mode", ["committed", "deleted", "staged"])
def test_git_protocol(attempt, tmp_path, path, reserved, mode):
    git(tmp_path, "init")
    git(tmp_path, "commit", "--allow-empty", "-m", "base")
    attempt.ws, attempt.repo, attempt.base_sha = tmp_path, True, git(tmp_path, "rev-parse", "HEAD")
    attempt.prepare_question_files(tmp_path)
    assert "/" + reserved in (tmp_path / ".git/info/exclude").read_text().splitlines()
    (tmp_path / reserved).write_text("{}")
    git(tmp_path, "add", "-f", reserved)
    if mode != "staged":
        git(tmp_path, "commit", "-m", "reserved")
        if mode == "deleted":
            git(tmp_path, "rm", reserved)
            git(tmp_path, "commit", "-m", "delete")
    attempt.take_question(tmp_path)
    (tmp_path / "work").touch()
    body = {}
    attempt.git_result(body, 0)
    if mode == "staged":
        assert body["bundle_b64"]
        assert git(tmp_path, "ls-tree", "--name-only", "-r", "HEAD") == "work"
    else:
        assert body == {"failure_class": "evidence_missing"}
