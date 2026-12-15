"""Seams onto the S4 sandbox GitLab (ADR-0018): env, host-side broker config, plumbing commits, a rogue CA. Never prints values."""
from __future__ import annotations

import os
import subprocess
import uuid
from pathlib import Path
from typing import Any

from cc_testkit.env import CC_ROOT, StackNotUp


def env() -> dict[str, str]:
    f = Path(os.environ.get("CC_STATE_DIR", CC_ROOT / ".state")) / "gitlab.env"
    if not f.is_file():
        raise StackNotUp(f"{f.name} not found: sandbox GitLab not provisioned (scripts/gitlab-up.sh, ADR-0018)")
    return dict(line.split("=", 1) for line in f.read_text().splitlines() if "=" in line and not line.startswith("#"))


def config(e: dict[str, str] | None = None, *, ca_file: str | None = None) -> Any:
    """Host-side broker config: the certificate carries IP:127.0.0.1, so TLS verifies against the test CA without name tricks."""
    from cc_engine.adapters import git_gitlab
    e = e or env()
    return git_gitlab.GitLabConfig(url=f"https://127.0.0.1:{e['CC_GITLAB_PORT']}", project_id=int(e["CC_GITLAB_PROJECT_ID"]),
                                   project_path="cc-sandbox/app", token=e["CC_GITLAB_BROKER_TOKEN"], ca_file=ca_file or e["CC_GITLAB_CA_FILE"])


def rogue_ca(directory: Path) -> str:
    """A CA that did not sign the GitLab certificate (G4-007)."""
    directory.mkdir(parents=True, exist_ok=True)
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=rogue",  # noqa: S603,S607
                    "-keyout", str(directory / "k"), "-out", str(directory / "ca.crt")], check=True, capture_output=True)
    return str(directory / "ca.crt")


def commit_on(repo: Path, parent: str, files: dict[str, str], message: str) -> str:
    """A commit on top of `parent` in a bare repo, built with plumbing (no worktree, no hooks)."""
    from cc_engine.adapters.git_local import _git
    idx = repo / f"index-{uuid.uuid4().hex}"
    ienv = {"GIT_INDEX_FILE": str(idx)}
    try:
        _git(repo, "read-tree", parent, env=ienv)
        for path, body in files.items():
            blob = _git(repo, "hash-object", "-w", "--stdin", input_=body.encode())
            _git(repo, "update-index", "--add", "--cacheinfo", f"100644,{blob},{path}", env=ienv)
        tree = _git(repo, "write-tree", env=ienv)
        return _git(repo, "commit-tree", tree, "-p", parent, "-m", message)
    finally:
        idx.unlink(missing_ok=True)
