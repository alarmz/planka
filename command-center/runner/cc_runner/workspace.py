"""Runner git workspace (ADR-0013 §1, SPEC §6.1/§7). The runner never holds a write credential for any repository:
it receives a bundle from the Engine (the broker), works in its own directory and hands back a bundle + head SHA.

- dev: clone the source bundle, check out the base, let the provider work, commit everything, bundle base..HEAD.
- review/validation: read-only checkout of the candidate; afterwards HEAD and the tree must be untouched.
Git runs without system/global config, hooks or remote protocols.
"""
from __future__ import annotations

import contextlib
import hashlib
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
            # every ref of the bundle, not only refs/heads/* (a stage gets refs/cc/candidates/<task>; a clone would miss it)
            dest.mkdir(mode=0o700)
            git(dest, "init", "-q")
            git(dest, "-c", "protocol.file.allow=always", "fetch", "-q", str(b), "+refs/*:refs/src/*")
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


_SAFE = ("-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.excludesFile=" + os.devnull,
         "-c", "core.attributesFile=" + os.devnull, "--no-optional-locks")


def fingerprint(dest: Path) -> str:
    """Digest of the git metadata a provider could rewrite to change what git reports (config: fsmonitor, filters,
    worktree; info/exclude). Taken right after prepare(); untouched() refuses to run git on a changed one."""
    h = hashlib.sha256()
    for rel in ("config", "info/exclude", "info/attributes"):
        p = dest / ".git" / rel
        h.update(rel.encode() + b"\0" + (p.read_bytes() if p.is_file() else b"-") + b"\0")
    return h.hexdigest()


def _git_idx(dest: Path, index: Path, *args: str) -> str:
    p = subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "safe.directory=*", *_SAFE,  # noqa: S603,S607
                        "--work-tree", str(dest), "--git-dir", str(dest / ".git"), *args], cwd=dest, capture_output=True,
                       env={**_env(), "GIT_INDEX_FILE": str(index)}, check=False, timeout=120)
    if p.returncode not in (0, 1):  # check-ignore exits 1 when nothing is ignored
        raise WorkspaceError(f"git {args[0]}: {p.stderr.decode(errors='replace').strip()[:300]}")
    return p.stdout.decode(errors="surrogateescape")


def untouched(dest: Path, sha: str, fp: str | None = None) -> bool:
    """A review/validation workspace after the provider: same commit and exactly the candidate's tree (internal review R3).

    The provider runs as the runner's uid and may rewrite .git, so nothing it controls is trusted: the git metadata must
    match the fingerprint taken at prepare() (else no git command runs at all), the comparison uses a fresh index read
    from the candidate (index flags like skip-worktree/assume-unchanged are gone), and an ignored file is accepted only
    when a .gitignore tracked in the candidate ignores it (build outputs the project itself declares)."""
    try:
        if fp is not None and fingerprint(dest) != fp:
            return False
        if git(dest, *_SAFE, "rev-parse", "HEAD") != sha:
            return False
        with tempfile.TemporaryDirectory() as d:
            idx = Path(d) / "index"
            _git_idx(dest, idx, "read-tree", sha)
            out = _git_idx(dest, idx, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching")
            ignored = []
            for e in filter(None, out.split("\0")):
                if e[:2] != "!!":
                    return False  # modified, deleted or new (not ignored)
                ignored.append(e[3:])
            if not ignored:
                return True
            tracked = set(_git_idx(dest, idx, "ls-tree", "-r", "-z", "--name-only", sha).split("\0"))
            res = subprocess.run(["git", "-c", "safe.directory=*", *_SAFE, "--work-tree", str(dest), "--git-dir", str(dest / ".git"),  # noqa: S603,S607
                                  "check-ignore", "-v", "-z", "--no-index", "--stdin", "-z"], input="\0".join(ignored).encode(),
                                 cwd=dest, capture_output=True, env={**_env(), "GIT_INDEX_FILE": str(idx)}, check=False, timeout=120)
            f = res.stdout.decode(errors="surrogateescape").split("\0")
            sources = {f[i] for i in range(0, len(f) - 3, 4)}
            seen = {f[i + 3] for i in range(0, len(f) - 3, 4)}
            # every ignored path explained, and only by .gitignore files the candidate tracks (never info/exclude or a new one)
            return seen >= set(ignored) and all(s in tracked and s.rsplit("/", 1)[-1] == ".gitignore" for s in sources)
    except (WorkspaceError, OSError, subprocess.SubprocessError):
        return False


def remove(dest: Path) -> None:
    if not dest.exists():
        return
    with contextlib.suppress(OSError):
        _chmod_tree(dest, writable=True)
    shutil.rmtree(dest, ignore_errors=True)
