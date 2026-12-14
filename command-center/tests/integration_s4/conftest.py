"""S4 sandbox GitLab integration tests (ADR-0018). They need the ccs4 stack: scripts/gitlab-up.sh.

Not acceptance cases (no case id, no evidence record). Run:
  PYTHONPATH=tools:engine .venv/bin/pytest tests/integration_s4 -p no:cacheprovider
The env file (.state/gitlab.env, 0600) is read here and never printed."""
from __future__ import annotations

import os
import subprocess
import uuid
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
STATE = Path(os.environ.get("CC_STATE_DIR", ROOT / ".state"))


def _env() -> dict[str, str]:
    f = STATE / "gitlab.env"
    if not f.is_file():
        raise RuntimeError(f"INFRA: {f} missing; run scripts/gitlab-up.sh (ADR-0018)")
    out: dict[str, str] = {}
    for line in f.read_text().splitlines():
        if "=" in line and not line.startswith("#"):
            k, v = line.split("=", 1)
            out[k] = v
    return out


@pytest.fixture(scope="session")
def glenv() -> dict[str, str]:
    return _env()


@pytest.fixture(scope="session")
def glcfg(glenv: dict[str, str]):  # type: ignore[no-untyped-def]
    from cc_engine.adapters import git_gitlab
    # host side: the certificate carries IP:127.0.0.1, so TLS is verified against the test CA without name tricks
    return git_gitlab.GitLabConfig(url=f"https://127.0.0.1:{glenv['CC_GITLAB_PORT']}", project_id=int(glenv["CC_GITLAB_PROJECT_ID"]),
                                   project_path="cc-sandbox/app", token=glenv["CC_GITLAB_BROKER_TOKEN"], ca_file=glenv["CC_GITLAB_CA_FILE"])


@pytest.fixture(scope="session")
def rogue_ca(tmp_path_factory: pytest.TempPathFactory) -> str:
    """A CA that did not sign the GitLab certificate (G4-007: wrong CA must be refused)."""
    d = tmp_path_factory.mktemp("rogue")
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=rogue",
                    "-keyout", str(d / "k"), "-out", str(d / "ca.crt")], check=True, capture_output=True)
    return str(d / "ca.crt")


@pytest.fixture()
def uid() -> str:
    return uuid.uuid4().hex[:12]


def commit_on(repo: Path, parent: str, files: dict[str, str], message: str) -> str:
    """Test helper: a commit on top of `parent` in a bare repo, built with plumbing (no worktree, no hooks)."""
    from cc_engine.adapters.git_local import _git
    idx = repo / f"index-{uuid.uuid4().hex}"
    env = {"GIT_INDEX_FILE": str(idx)}
    try:
        _git(repo, "read-tree", parent, env=env)
        for path, body in files.items():
            blob = _git(repo, "hash-object", "-w", "--stdin", input_=body.encode())
            _git(repo, "update-index", "--add", "--cacheinfo", f"100644,{blob},{path}", env=env)
        tree = _git(repo, "write-tree", env=env)
        return _git(repo, "commit-tree", tree, "-p", parent, "-m", message)
    finally:
        idx.unlink(missing_ok=True)
