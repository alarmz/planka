"""Local Git broker of the fake profile (ADR-0013 §1, SPEC §7, ADR-0008): one bare repo per project, written ONLY here.

- import_bundle: verify a runner's bundle in quarantine (digest, size, ancestry, paths) before it becomes an agent ref.
- make_candidate: the exact content that would be merged (fast-forward head, or a merge commit onto the current main).
- merge: compare-and-swap of main to the validated candidate, read back SHA and tree (an exit code is not a merge).
- smoke: declarative post-merge checks; code from a commit is never executed.

Git runs without system/global config, hooks or remote protocols. Nothing here talks to a network.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any

MAX_BUNDLE_BYTES = 4 * 1024 * 1024
PROTECTED = (".cc/", ".gitlab-ci.yml", ".gitmodules")
SEED_FILES = {"README.md": "# Command Center sandbox repository\n\nManaged by the Engine's Git broker (ADR-0013).\n",
              ".cc/smoke.json": json.dumps({"required_paths": ["README.md"]}, indent=2) + "\n"}
_SHA = re.compile(r"^[0-9a-f]{40}$")
_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
_IDENT = {"GIT_AUTHOR_NAME": "cc-broker", "GIT_AUTHOR_EMAIL": "broker@cc.invalid", "GIT_COMMITTER_NAME": "cc-broker",
          "GIT_COMMITTER_EMAIL": "broker@cc.invalid"}


class GitError(Exception):
    pass


class Rejected(GitError):
    def __init__(self, reason: str, detail: str = "") -> None:
        super().__init__(f"{reason}: {detail}" if detail else reason)
        self.reason, self.detail = reason, detail


class Conflict(GitError):
    pass


class TargetMoved(GitError):
    def __init__(self, current: str) -> None:
        super().__init__(f"target moved to {current}")
        self.current = current


def _env(extra: dict[str, str] | None = None) -> dict[str, str]:
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LANG": "C.UTF-8", "HOME": tempfile.gettempdir(),
           "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull, "GIT_TERMINAL_PROMPT": "0", **_IDENT}
    return {**env, **(extra or {})}


def _git(repo: Path, *args: str, check: bool = True, input_: bytes | None = None, env: dict[str, str] | None = None) -> str:
    cmd = ["git", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.file.allow=never",
           "-c", "core.symlinks=false", "-c", "safe.directory=*", "-C", str(repo), *args]
    p = subprocess.run(cmd, input=input_, capture_output=True, env=_env(env), check=False, timeout=60)  # noqa: S603
    if check and p.returncode != 0:
        raise GitError(f"git {args[0]} failed: {p.stderr.decode(errors='replace').strip()[:300]}")
    return p.stdout.decode().strip()


def _ok(repo: Path, *args: str) -> bool:
    try:
        _git(repo, *args)
        return True
    except GitError:
        return False


def repo_path(root: Path | str, project_id: str) -> Path:
    if not _NAME.match(project_id or ""):
        raise ValueError("project id is not a safe repository name")
    return Path(root) / f"{project_id}.git"


def ensure_repo(root: Path | str, project_id: str) -> Path:
    """Create the project's bare repo with a seed `main` on first use (idempotent)."""
    r = repo_path(root, project_id)
    if (r / "HEAD").is_file() and _ok(r, "rev-parse", "--verify", "-q", "refs/heads/main"):
        return r
    Path(root).mkdir(parents=True, exist_ok=True, mode=0o700)
    r.mkdir(exist_ok=True, mode=0o700)
    _git(r, "init", "-q", "--bare", "-b", "main")
    blobs = {p: _git(r, "hash-object", "-w", "--stdin", input_=body.encode()) for p, body in SEED_FILES.items()}
    cc_tree = _git(r, "mktree", input_=f"100644 blob {blobs['.cc/smoke.json']}\tsmoke.json\n".encode())
    root_tree = _git(r, "mktree", input_=f"040000 tree {cc_tree}\t.cc\n100644 blob {blobs['README.md']}\tREADME.md\n".encode())
    seed = _git(r, "commit-tree", root_tree, "-m", "seed", env={"GIT_AUTHOR_DATE": "2026-01-01T00:00:00Z",
                                                              "GIT_COMMITTER_DATE": "2026-01-01T00:00:00Z"})
    _git(r, "update-ref", "refs/heads/main", seed, "0" * 40)
    return r


def head(repo: Path, ref: str = "refs/heads/main") -> str:
    return _git(repo, "rev-parse", "--verify", f"{ref}^{{commit}}")


def contains(repo: Path, sha: str, ref: str = "refs/heads/main") -> bool:
    """True when `ref` already holds `sha` (equal or an ancestor)."""
    return _ok(repo, "merge-base", "--is-ancestor", sha, ref)


def tree_of(repo: Path, sha: str) -> str:
    return _git(repo, "rev-parse", "--verify", f"{sha}^{{tree}}")


def source_bundle(repo: Path, ref: str) -> bytes:
    """Full history up to `ref` (what a runner may read; SPEC §7: provided by the broker at an approved SHA)."""
    with tempfile.TemporaryDirectory() as d:
        out = Path(d) / "src.bundle"
        # with HEAD when bundling main, so a plain clone of the bundle checks it out
        _git(repo, "bundle", "create", "-q", str(out), ref, *(["HEAD"] if ref == "refs/heads/main" else []))
        return out.read_bytes()


def b64decode_bounded(text: str, max_bytes: int) -> bytes:
    if not isinstance(text, str) or len(text) > (max_bytes * 4) // 3 + 8:
        raise Rejected("bundle_too_large")
    try:
        data = base64.b64decode(text.encode(), validate=True)
    except (binascii.Error, ValueError) as e:
        raise Rejected("bundle_invalid", "not base64") from e
    if len(data) > max_bytes:
        raise Rejected("bundle_too_large")
    return data


def _check_commits(repo: Path, base: str, head_sha: str, protected: tuple[str, ...] = PROTECTED) -> None:
    commits = _git(repo, "rev-list", f"{base}..{head_sha}").split()
    if not commits:
        raise Rejected("no_changes")
    for c in commits:
        parents = _git(repo, "rev-list", "--parents", "-n", "1", c).split()[1:]
        # -z: raw paths, never C-quoted (".cc/\303\251" would slip past a prefix check; internal review S9)
        parts = _git(repo, "diff-tree", "-r", "-z", "--no-commit-id", "--root" if not parents else "-m", c).split("\0")
        for meta, path in zip(parts[0::2], parts[1::2], strict=False):
            new_mode = meta.split()[1] if len(meta.split()) > 1 else ""
            if path.startswith(protected) or path in protected:
                raise Rejected("protected_path", path)
            if new_mode == "160000":
                raise Rejected("gitlink", path)
            if new_mode == "120000":
                raise Rejected("symlink", path)


def import_bundle(repo: Path, *, task_id: str, attempt_id: str, data: bytes, sha256: str, base_sha: str, head_sha: str,
                  max_bytes: int = MAX_BUNDLE_BYTES, protected: tuple[str, ...] = PROTECTED) -> str:
    """Verify a dev attempt's bundle in quarantine; on success it becomes refs/heads/agent/<task>/<attempt>."""
    if not (_NAME.match(task_id) and _NAME.match(attempt_id)):
        raise Rejected("bad_ref_name")
    if len(data) > max_bytes:
        raise Rejected("bundle_too_large")
    if hashlib.sha256(data).hexdigest() != sha256:
        raise Rejected("bundle_digest_mismatch")
    if not (_SHA.match(base_sha or "") and _SHA.match(head_sha or "")):
        raise Rejected("bundle_invalid", "base/head must be 40-hex SHAs")
    if not _ok(repo, "cat-file", "-e", f"{base_sha}^{{commit}}"):
        raise Rejected("base_unknown", base_sha)
    if base_sha == head_sha or not data:
        raise Rejected("no_changes")
    q = f"refs/cc/quarantine/{attempt_id}"
    with tempfile.TemporaryDirectory() as d:
        b = Path(d) / "in.bundle"
        b.write_bytes(data)
        try:
            _git(repo, "bundle", "verify", "-q", str(b))
            heads = _git(repo, "bundle", "list-heads", str(b)).split()
            if head_sha not in heads:
                raise Rejected("head_mismatch", "declared head is not in the bundle")
            _git(repo, "fetch", "-q", "--no-tags", "--no-write-fetch-head", str(b), f"+{head_sha}:{q}",
                 env={"GIT_ALLOW_PROTOCOL": "file"})
        except Rejected:
            raise
        except GitError as e:
            _git(repo, "update-ref", "-d", q, check=False)
            raise Rejected("bundle_invalid", str(e)) from e
    try:
        if head(repo, q) != head_sha:
            raise Rejected("head_mismatch")
        if not _ok(repo, "merge-base", "--is-ancestor", base_sha, head_sha):
            raise Rejected("not_descendant")
        _check_commits(repo, base_sha, head_sha, protected)
        ref = f"refs/heads/agent/{task_id}/{attempt_id}"
        _git(repo, "update-ref", ref, head_sha)
        return ref
    finally:
        _git(repo, "update-ref", "-d", q, check=False)


def make_candidate(repo: Path, task_id: str, head_sha: str) -> dict[str, str]:
    """Candidate = what would be merged into the CURRENT main (ADR-0008). Raises Conflict; never resolves one."""
    if not _NAME.match(task_id):
        raise Rejected("bad_ref_name")
    target = head(repo)
    if _ok(repo, "merge-base", "--is-ancestor", target, head_sha):
        cand = head_sha  # fast-forward: the candidate is exactly the reviewed head
    else:
        p = subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-C", str(repo), "merge-tree", "--write-tree", target, head_sha],  # noqa: S603,S607
                           capture_output=True, env=_env(), check=False, timeout=60)
        if p.returncode == 1:
            raise Conflict(p.stdout.decode(errors="replace").strip()[:500])
        if p.returncode != 0:
            raise GitError(f"merge-tree failed: {p.stderr.decode(errors='replace')[:300]}")
        tree = p.stdout.decode().split()[0]
        cand = _git(repo, "commit-tree", tree, "-p", target, "-p", head_sha, "-m", f"cc: merge candidate for task {task_id}")
    _git(repo, "update-ref", f"refs/cc/candidates/{task_id}", cand)
    return {"candidate_sha": cand, "target_sha": target, "tree": tree_of(repo, cand)}


def merge(repo: Path, candidate_sha: str, target_sha: str, tree: str) -> dict[str, Any]:
    """Compare-and-swap main from target_sha to candidate_sha, then read back. Replay-safe: when main already holds the
    candidate (a lost DB commit, possibly with later merges on top; review E7) nothing moves and it is reported as merged."""
    if tree_of(repo, candidate_sha) != tree:
        raise GitError("candidate tree differs from the validated tree")
    cur = head(repo)
    already = cur == candidate_sha or contains(repo, candidate_sha)
    if already:
        return {"merged_sha": candidate_sha, "tree": tree, "target_before": target_sha, "already_merged": True}
    if not already:
        if cur != target_sha:
            raise TargetMoved(cur)
        p = subprocess.run(["git", "-C", str(repo), "update-ref", "-m", "cc: protected merge", "refs/heads/main", candidate_sha, target_sha],  # noqa: S603,S607
                           capture_output=True, env=_env(), check=False, timeout=60)
        if p.returncode != 0:
            raise TargetMoved(head(repo))
    if head(repo) != candidate_sha or tree_of(repo, "refs/heads/main") != tree:
        raise GitError("read-back after merge does not match the candidate")
    return {"merged_sha": candidate_sha, "tree": tree, "target_before": target_sha, "already_merged": already}


def revert_commit(repo: Path, current: str, merged_sha: str, target_before: str, message: str) -> dict[str, str]:
    """Controlled revert (G4-010): a NEW commit on top of `current` that removes what `merged_sha` brought relative to
    `target_before` (3-way: base = merged, ours = current, theirs = target_before). History is never rewritten."""
    p = subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-C", str(repo), "merge-tree", "--write-tree",  # noqa: S603,S607
                        f"--merge-base={merged_sha}", current, target_before], capture_output=True, env=_env(), check=False, timeout=60)
    if p.returncode == 1:
        raise Conflict(p.stdout.decode(errors="replace").strip()[:500])
    if p.returncode != 0:
        raise GitError(f"merge-tree failed: {p.stderr.decode(errors='replace')[:300]}")
    tree = p.stdout.decode().split()[0]
    sha = _git(repo, "commit-tree", tree, "-p", current, "-m", message)
    return {"sha": sha, "tree": tree}


def smoke(repo: Path, target_before: str) -> dict[str, Any]:
    """Post-merge smoke (declarative): required paths present, history kept, object graph connected."""
    main = head(repo)
    checks: list[dict[str, Any]] = []
    try:
        required = json.loads(_git(repo, "show", f"{main}:.cc/smoke.json")).get("required_paths", [])
    except (GitError, ValueError):
        required = None
    files = set(_git(repo, "ls-tree", "-r", "--name-only", main).splitlines())
    missing = sorted(set(required or []) - files) if required is not None else [".cc/smoke.json"]
    checks.append({"name": "required_paths", "ok": not missing, "missing": missing})
    kept = target_before in _git(repo, "rev-list", "--first-parent", main).split()
    checks.append({"name": "history_kept", "ok": kept})
    checks.append({"name": "connectivity", "ok": _ok(repo, "fsck", "--connectivity-only", "--no-dangling")})
    return {"status": "pass" if all(c["ok"] for c in checks) else "fail", "checks": checks, "main": main}
