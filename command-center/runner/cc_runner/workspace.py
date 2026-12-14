"""Runner git workspace (ADR-0013 §1, SPEC §6.1/§7). The runner never holds a write credential for any repository:
it receives a bundle from the Engine (the broker), works in its own directory and hands back a bundle + head SHA.

- dev: clone the source bundle, check out the base, let the provider work, commit everything, bundle base..HEAD.
- review/validation: read-only checkout of the candidate; afterwards HEAD and the tree must be untouched.
Git runs without system/global config, hooks or remote protocols.
"""
from __future__ import annotations

import contextlib
import os
import shutil
import stat
import subprocess
import tempfile
from pathlib import Path

IDENT = {"GIT_AUTHOR_NAME": "cc-runner", "GIT_AUTHOR_EMAIL": "runner@cc.invalid", "GIT_COMMITTER_NAME": "cc-runner",
         "GIT_COMMITTER_EMAIL": "runner@cc.invalid"}


class WorkspaceError(Exception):
    pass


def _env() -> dict[str, str]:
    return {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LANG": "C.UTF-8", "HOME": tempfile.gettempdir(),
            "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull, "GIT_TERMINAL_PROMPT": "0", **IDENT}


def git(cwd: Path, *args: str) -> str:
    p = subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "safe.directory=*",  # noqa: S603,S607
                        *args], cwd=cwd, capture_output=True, env=_env(), check=False, timeout=120)
    if p.returncode != 0:
        raise WorkspaceError(f"git {args[0]}: {p.stderr.decode(errors='replace').strip()[:300]}")
    return p.stdout.decode().strip()


def _chmod_tree(root: Path, writable: bool) -> None:
    for d, dirs, files in os.walk(root):
        for name in files + dirs:
            p = Path(d) / name
            if p.is_symlink():
                continue
            m = p.stat().st_mode
            p.chmod((m | stat.S_IWUSR) if writable else (m & ~(stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH)))
    m = root.stat().st_mode
    root.chmod((m | stat.S_IWUSR) if writable else (m & ~(stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH)))


def prepare(bundle: bytes, sha: str, dest: Path, *, readonly: bool) -> None:
    """Clone the bundle into `dest` and check out `sha` (detached)."""
    dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(dir=dest.parent) as d:
        b = Path(d) / "src.bundle"
        b.write_bytes(bundle)
        try:
            git(dest.parent, "-c", "protocol.file.allow=always", "clone", "-q", "--no-checkout", str(b), str(dest))
            git(dest, "checkout", "-q", "--detach", sha)
        except WorkspaceError:
            remove(dest)
            raise
    if git(dest, "rev-parse", "HEAD") != sha:
        remove(dest)
        raise WorkspaceError("checked-out commit differs from the requested one")
    if readonly:
        _chmod_tree(dest, writable=False)


def collect(dest: Path, base_sha: str, *, message: str) -> tuple[str, bytes] | None:
    """Commit every change of the workspace; (head, bundle base..HEAD) or None when nothing changed."""
    git(dest, "add", "-A")
    if git(dest, "status", "--porcelain"):
        git(dest, "commit", "-q", "--no-verify", "-m", message)
    head = git(dest, "rev-parse", "HEAD")
    if head == base_sha:
        return None
    with tempfile.TemporaryDirectory(dir=dest.parent) as d:
        out = Path(d) / "out.bundle"
        git(dest, "bundle", "create", "-q", str(out), f"{base_sha}..HEAD")
        return head, out.read_bytes()


def untouched(dest: Path, sha: str) -> bool:
    """A review/validation workspace after the provider: same commit, no change in the tree."""
    try:
        return git(dest, "rev-parse", "HEAD") == sha and git(dest, "--no-optional-locks", "status", "--porcelain") == ""
    except WorkspaceError:
        return False


def remove(dest: Path) -> None:
    if not dest.exists():
        return
    with contextlib.suppress(OSError):
        _chmod_tree(dest, writable=True)
    shutil.rmtree(dest, ignore_errors=True)
