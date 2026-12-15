"""ADR-0013 §1: the runner's git workspace. Dev: clone the source bundle at base, let the provider work, commit everything and
bundle base..HEAD. Review/validation: read-only checkout of the candidate, verified untouched afterwards. Real git, no mocks.
TDD RED: cc_runner.workspace does not exist before the GREEN phase."""
from __future__ import annotations

import os
import stat
import subprocess
from pathlib import Path

import pytest

ENV = {"PATH": os.environ["PATH"], "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "HOME": "/nonexistent",
       "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x.invalid", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@x.invalid"}


def wsm():
    from cc_runner import workspace
    return workspace


def git(*args: str, cwd: Path) -> str:
    return subprocess.run(["git", *args], cwd=cwd, env=ENV, check=True, capture_output=True, text=True).stdout.strip()


@pytest.fixture()
def source(tmp_path: Path) -> tuple[bytes, str]:
    """A source bundle of a one-commit repo (what the Engine's /source returns) and its commit."""
    r = tmp_path / "origin"
    r.mkdir()
    git("init", "-q", "-b", "main", cwd=r)
    (r / "README.md").write_text("seed\n")
    git("add", "-A", cwd=r)
    git("commit", "-q", "-m", "seed", cwd=r)
    sha = git("rev-parse", "HEAD", cwd=r)
    b = tmp_path / "src.bundle"
    git("bundle", "create", "-q", str(b), "main", cwd=r)
    return b.read_bytes(), sha


def test_dev_workspace_change_is_committed_and_bundled(tmp_path: Path, source):
    data, base = source
    ws = tmp_path / "ws"
    wsm().prepare(data, base, ws, readonly=False)
    assert git("rev-parse", "HEAD", cwd=ws) == base
    (ws / "work.md").write_text("done\n")
    got = wsm().collect(ws, base, message="cc: attempt X")
    assert got is not None
    head, bundle = got
    assert head != base and len(head) == 40
    # the bundle needs exactly the base as prerequisite and carries the head
    out = tmp_path / "out.bundle"
    out.write_bytes(bundle)
    v = subprocess.run(["git", "bundle", "list-heads", str(out)], env=ENV, check=True, capture_output=True, text=True).stdout
    assert head in v
    assert git("log", "-1", "--format=%an <%ae>", cwd=ws) == "cc-runner <runner@cc.invalid>"


def test_dev_workspace_without_changes_yields_nothing(tmp_path: Path, source):
    data, base = source
    ws = tmp_path / "ws"
    wsm().prepare(data, base, ws, readonly=False)
    assert wsm().collect(ws, base, message="m") is None


def test_stage_workspace_is_read_only_and_checked_untouched(tmp_path: Path, source):
    data, sha = source
    ws = tmp_path / "ro"
    wsm().prepare(data, sha, ws, readonly=True)
    assert not (ws / "README.md").stat().st_mode & (stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH)
    assert not ws.stat().st_mode & stat.S_IWUSR
    assert wsm().untouched(ws, sha) is True
    wsm().remove(ws)
    assert not ws.exists()


def test_untouched_detects_a_changed_workspace(tmp_path: Path, source):
    data, sha = source
    ws = tmp_path / "rw"
    wsm().prepare(data, sha, ws, readonly=False)
    (ws / "README.md").write_text("changed\n")
    assert wsm().untouched(ws, sha) is False
    assert wsm().untouched(ws, "b" * 40) is False


def test_prepare_refuses_a_bundle_without_the_commit(tmp_path: Path, source):
    data, _ = source
    with pytest.raises(wsm().WorkspaceError):
        wsm().prepare(data, "c" * 40, tmp_path / "x", readonly=False)
    with pytest.raises(wsm().WorkspaceError):
        wsm().prepare(b"garbage", "c" * 40, tmp_path / "y", readonly=False)


# ---- internal review R3: the provider runs as the runner's uid and can rewrite .git; the check must not trust it
def _stage(tmp_path: Path, source, name: str = "st"):
    data, sha = source
    ws = tmp_path / name
    wsm().prepare(data, sha, ws, readonly=False)  # as if the provider had chmod u+w'ed its read-only tree
    return ws, sha, wsm().fingerprint(ws)


def test_untouched_sees_a_change_hidden_by_skip_worktree(tmp_path: Path, source):
    ws, sha, fp = _stage(tmp_path, source)
    (ws / "README.md").write_text("edited test\n")
    git("update-index", "--skip-worktree", "README.md", cwd=ws)
    assert wsm().untouched(ws, sha, fp) is False


def test_untouched_sees_a_new_file_hidden_by_info_exclude(tmp_path: Path, source):
    ws, sha, fp = _stage(tmp_path, source)
    (ws / "evil.py").write_text("x = 1\n")
    with (ws / ".git" / "info" / "exclude").open("a") as f:
        f.write("evil.py\n")
    assert wsm().untouched(ws, sha, fp) is False


def test_untouched_sees_files_hidden_by_a_new_nested_gitignore(tmp_path: Path, source):
    ws, sha, fp = _stage(tmp_path, source)
    (ws / "sub").mkdir()
    (ws / "sub" / ".gitignore").write_text("*\n")
    (ws / "sub" / "x.py").write_text("x = 1\n")
    assert wsm().untouched(ws, sha, fp) is False


def test_untouched_never_runs_a_provider_written_fsmonitor(tmp_path: Path, source):
    ws, sha, fp = _stage(tmp_path, source)
    marker = tmp_path / "ran"
    hook = tmp_path / "fsmon.sh"
    hook.write_text(f"#!/bin/sh\ntouch {marker}\nexit 1\n")
    hook.chmod(0o755)
    git("config", "core.fsmonitor", str(hook), cwd=ws)
    assert wsm().untouched(ws, sha, fp) is False
    assert not marker.exists(), "the runner executed provider-chosen code"


def test_untouched_allows_outputs_the_candidate_itself_ignores(tmp_path: Path):
    r = tmp_path / "origin"
    r.mkdir()
    git("init", "-q", "-b", "main", cwd=r)
    (r / ".gitignore").write_text("build/\n")
    (r / "README.md").write_text("seed\n")
    git("add", "-A", cwd=r)
    git("commit", "-q", "-m", "seed", cwd=r)
    sha = git("rev-parse", "HEAD", cwd=r)
    b = tmp_path / "src.bundle"
    git("bundle", "create", "-q", str(b), "main", cwd=r)
    ws = tmp_path / "v"
    wsm().prepare(b.read_bytes(), sha, ws, readonly=False)
    fp = wsm().fingerprint(ws)
    (ws / "build").mkdir()
    (ws / "build" / "out.txt").write_text("artifact\n")
    assert wsm().untouched(ws, sha, fp) is True


def test_prepare_checks_out_a_candidate_bundled_under_a_non_branch_ref(tmp_path: Path):
    """What the broker sends a review/validation stage: refs/cc/candidates/<task> only (official e2e 351a7c7c: 'unable to read
    tree' — a plain clone fetches refs/heads/* only)."""
    r = tmp_path / "origin"
    r.mkdir()
    git("init", "-q", "-b", "main", cwd=r)
    (r / "README.md").write_text("seed\n")
    git("add", "-A", cwd=r)
    git("commit", "-q", "-m", "seed", cwd=r)
    git("checkout", "-q", "-b", "work", cwd=r)
    (r / "feature.md").write_text("candidate\n")
    git("add", "-A", cwd=r)
    git("commit", "-q", "-m", "candidate", cwd=r)
    cand = git("rev-parse", "HEAD", cwd=r)
    git("update-ref", "refs/cc/candidates/t1", cand, cwd=r)
    b = tmp_path / "cand.bundle"
    git("bundle", "create", "-q", str(b), "refs/cc/candidates/t1", cwd=r)
    ws = tmp_path / "rv"
    wsm().prepare(b.read_bytes(), cand, ws, readonly=True)
    assert (ws / "feature.md").read_text() == "candidate\n"
    assert wsm().untouched(ws, cand, None) is True
