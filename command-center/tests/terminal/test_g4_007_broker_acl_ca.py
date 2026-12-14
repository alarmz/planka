"""G4-007 broker ACL/CA (FR-G4-007, owner W6, profile sandbox, terminal; ADR-0018, SPEC §6.2).
Given 未授權 branch/bundle/remote 及不可信 TLS; When 提交越權 push、惡意路徑/remote、錯 CA;
Then 拒絕；Git 安全配置有效；不關 TLS、不執行 repo hooks。"""
from __future__ import annotations

import hashlib
import subprocess
import uuid
from pathlib import Path

import pytest
from cc_engine.adapters import git_gitlab, git_local
from cc_engine.domain.gitlab_flow import PROTECTED
from cc_testkit import gitlab as kit

C = "G4-007"


def bundle_of(repo: Path, base: str, head: str, tmp: Path) -> bytes:
    ref = f"refs/cc/test/{uuid.uuid4().hex}"
    git_local._git(repo, "update-ref", ref, head)
    out = tmp / f"{uuid.uuid4().hex}.bundle"
    git_local._git(repo, "bundle", "create", "-q", str(out), f"{base}..{ref}")
    git_local._git(repo, "update-ref", "-d", ref)
    return out.read_bytes()


def entry_commit(repo: Path, parent: str, mode: str, path: str, target: str) -> str:
    """A commit adding `path` with a raw mode (120000 symlink, 160000 gitlink)."""
    idx = repo / f"index-{uuid.uuid4().hex}"
    env = {"GIT_INDEX_FILE": str(idx)}
    try:
        git_local._git(repo, "read-tree", parent, env=env)
        obj = target if mode == "160000" else git_local._git(repo, "hash-object", "-w", "--stdin", input_=target.encode())
        git_local._git(repo, "update-index", "--add", "--cacheinfo", f"{mode},{obj},{path}", env=env)
        return git_local._git(repo, "commit-tree", git_local._git(repo, "write-tree", env=env), "-p", parent, "-m", "malicious")
    finally:
        idx.unlink(missing_ok=True)


def test_G4_007_unauthorized_refs_paths_remotes_and_wrong_ca_are_refused_and_repo_hooks_never_run(tmp_path: Path, record) -> None:
    cfg = kit.config()
    client = git_gitlab.GitLabClient(cfg)
    repo = git_gitlab.ensure_mirror(tmp_path / "git", "g4-007", cfg)
    main_before = client.branch_sha("main")
    base = git_local.head(repo)

    # 1. hooks planted in the broker's repository must never run (core.hooksPath=/dev/null)
    marker = tmp_path / "hook-ran"
    for h in ("pre-push", "reference-transaction", "post-checkout", "pre-receive"):
        (repo / "hooks").mkdir(exist_ok=True)
        (repo / "hooks" / h).write_text(f"#!/bin/sh\ntouch {marker}\n")
        (repo / "hooks" / h).chmod(0o755)

    # 2. unauthorized refs: main, other branches, tags, traversal
    uid = uuid.uuid4().hex[:10]
    change = kit.commit_on(repo, base, {f"notes/{uid}.md": "x\n"}, "change")
    for ref in ("refs/heads/main", "refs/tags/v1", "refs/heads/feature/x", "refs/heads/agent/../main", "refs/heads/cc/candidate/t/x"):
        with pytest.raises(git_local.Rejected) as e:
            git_gitlab.push(repo, cfg, change, ref)
        record(C, f"push to {ref} refused", e.value.reason == "ref_not_allowed", e.value.reason)
    record(C, "GitLab main untouched by refused pushes", client.branch_sha("main") == main_before)

    # 3. malicious bundles: protected CI paths, symlink, gitlink (verified in quarantine before anything is pushed)
    cases = {"ci/run-tests.sh": kit.commit_on(repo, base, {"ci/run-tests.sh": "exit 0\n"}, "make CI pass"),
             ".gitlab-ci.yml": kit.commit_on(repo, base, {".gitlab-ci.yml": "stages: []\n"}, "drop CI"),
             ".cc/smoke.json": kit.commit_on(repo, base, {".cc/smoke.json": "{}\n"}, "drop smoke"),
             "symlink": entry_commit(repo, base, "120000", "notes/link", "/etc/passwd"),
             "gitlink": entry_commit(repo, base, "160000", "vendor/x", base)}
    want = {"ci/run-tests.sh": "protected_path", ".gitlab-ci.yml": "protected_path", ".cc/smoke.json": "protected_path",
            "symlink": "symlink", "gitlink": "gitlink"}
    for name, head in cases.items():
        data = bundle_of(repo, base, head, tmp_path)
        with pytest.raises(git_local.Rejected) as e:
            git_local.import_bundle(repo, task_id=f"t{uid}", attempt_id=f"a{uuid.uuid4().hex[:8]}", data=data,
                                    sha256=hashlib.sha256(data).hexdigest(), base_sha=base, head_sha=head, protected=PROTECTED)
        record(C, f"bundle with {name} refused", e.value.reason == want[name], e.value.reason)
    with pytest.raises(git_local.Rejected) as e:
        good = bundle_of(repo, base, change, tmp_path)
        git_local.import_bundle(repo, task_id=f"t{uid}", attempt_id="a1", data=good, sha256="0" * 64, base_sha=base, head_sha=change)
    record(C, "bundle with a wrong digest refused", e.value.reason == "bundle_digest_mismatch", e.value.reason)

    # 4. malicious remotes: only https on an allow-listed host, no credentials in the URL, fixed project path
    for url in ("ext::sh -c touch% /tmp/pwned", "file:///srv/repo.git", "http://127.0.0.1:47343", "https://evil.example",
                "https://u:p@127.0.0.1:47343", "https://127.0.0.1:47343/other/path"):
        with pytest.raises(ValueError):
            git_gitlab.GitLabConfig(url=url, project_id=cfg.project_id, project_path=cfg.project_path, token=cfg.token, ca_file=cfg.ca_file)
        record(C, f"remote {url.split(':')[0]}:… refused", True, url)
    with pytest.raises(ValueError):
        git_gitlab.GitLabConfig(url=cfg.url, project_id=cfg.project_id, project_path="cc-sandbox/../root", token=cfg.token, ca_file=cfg.ca_file)
    record(C, "project path traversal refused", True)

    # 5. wrong CA: refused for the API and for git; TLS is never switched off
    bad = kit.config(ca_file=kit.rogue_ca(tmp_path / "rogue"))
    with pytest.raises(git_gitlab.TLSRefused):
        git_gitlab.GitLabClient(bad).branch_sha("main")
    record(C, "API with a wrong CA refused (TLS verified)", True)
    with pytest.raises(git_gitlab.TLSRefused):
        git_gitlab.fetch_main(repo, bad)
    record(C, "git fetch with a wrong CA refused (TLS verified)", True)
    src = Path(git_gitlab.__file__).read_text()
    record(C, "broker git runs with http.sslVerify=true and no credential helper", "http.sslVerify=true" in src and "credential.helper=" in src)
    p = subprocess.run(["ps", "-eo", "args"], capture_output=True, text=True, check=False)
    record(C, "the broker token is not on any process command line", cfg.token not in p.stdout)

    # 6. an allowed push still works, and no planted hook ran during any of the above
    ok = git_gitlab.push(repo, cfg, change, f"refs/heads/agent/t{uid}/a1") == change
    record(C, "an allowed agent-branch push still works", ok)
    record(C, "no repository hook was executed", not marker.exists())
    assert ok and not marker.exists() and client.branch_sha("main") == main_before
