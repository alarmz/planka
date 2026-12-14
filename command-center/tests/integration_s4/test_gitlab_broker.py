"""F-S4-W6-01: the GitLab side of the Git broker against the ccs4 sandbox (ADR-0018, SPEC §6.2).

G4-001 unique MR/branch, broker is the only writer; G4-005 lost response -> reconcile finds one MR; G4-006 target race;
G4-007 ref ACL, remote and CA checks. RED first: cc_engine.adapters.git_gitlab does not exist yet."""
from __future__ import annotations

import time
from pathlib import Path

import httpx
import pytest
from cc_engine.adapters import git_gitlab, git_local

from .conftest import commit_on


@pytest.fixture()
def mirror(tmp_path: Path, glcfg):  # type: ignore[no-untyped-def]
    return git_gitlab.ensure_mirror(tmp_path / "git", "p1", glcfg)


def test_mirror_tracks_gitlab_main(mirror: Path, glcfg) -> None:  # type: ignore[no-untyped-def]
    client = git_gitlab.GitLabClient(glcfg)
    assert git_local.head(mirror) == client.branch_sha("main")
    assert git_gitlab.fetch_main(mirror, glcfg) == client.branch_sha("main")


def test_push_agent_branch_and_single_mr(mirror: Path, glcfg, uid: str) -> None:  # type: ignore[no-untyped-def]
    base = git_local.head(mirror)
    sha = commit_on(mirror, base, {f"notes/{uid}.txt": "hello\n"}, f"feat: {uid}")
    ref = f"refs/heads/agent/t{uid}/a1"
    assert git_gitlab.push(mirror, glcfg, sha, ref) == sha
    client = git_gitlab.GitLabClient(glcfg)
    assert client.branch_sha(f"agent/t{uid}/a1") == sha
    mr1, how1 = client.ensure_mr(f"agent/t{uid}/a1", "main", f"task t{uid}", op_key=f"t{uid}:a1")
    mr2, how2 = client.ensure_mr(f"agent/t{uid}/a1", "main", f"task t{uid}", op_key=f"t{uid}:a1")
    assert (how1, how2) == ("created", "existing")
    assert mr1["iid"] == mr2["iid"]
    assert len(client.mrs_for(f"agent/t{uid}/a1")) == 1
    assert "cc-op:" in mr1["description"]
    # the token never appears in what the broker returns
    assert glcfg.token not in repr(mr1) and glcfg.token not in repr(glcfg)


class _LoseCreateResponse(httpx.BaseTransport):
    """G4-005 fault: the MR is created on GitLab, then the response is lost (timeout)."""

    def __init__(self, inner: httpx.BaseTransport) -> None:
        self.inner, self.lost = inner, 0

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        resp = self.inner.handle_request(request)
        if request.method == "POST" and request.url.path.endswith("/merge_requests") and self.lost == 0:
            resp.read()
            self.lost += 1
            raise httpx.ReadTimeout("injected: response lost after create", request=request)
        return resp


def test_lost_create_response_reconciles_to_one_mr(mirror: Path, glcfg, uid: str) -> None:  # type: ignore[no-untyped-def]
    sha = commit_on(mirror, git_local.head(mirror), {f"notes/{uid}.txt": "x\n"}, f"feat: {uid}")
    git_gitlab.push(mirror, glcfg, sha, f"refs/heads/agent/t{uid}/a1")
    fault = _LoseCreateResponse(httpx.HTTPTransport(verify=glcfg.ssl_context()))
    client = git_gitlab.GitLabClient(glcfg, transport=fault)
    mr, how = client.ensure_mr(f"agent/t{uid}/a1", "main", f"task t{uid}", op_key=f"t{uid}:a1")
    assert fault.lost == 1 and how == "reconciled"
    assert [m["iid"] for m in git_gitlab.GitLabClient(glcfg).mrs_for(f"agent/t{uid}/a1")] == [mr["iid"]]


@pytest.mark.parametrize("ref", ["refs/heads/main", "refs/heads/master", "refs/tags/v1", "refs/heads/agent/../main",
                                 "refs/heads/agent/t1", "refs/heads/cc/candidate/t1/x", "refs/heads/feature/x", "HEAD"])
def test_push_outside_controlled_refs_is_refused(mirror: Path, glcfg, ref: str) -> None:  # type: ignore[no-untyped-def]
    with pytest.raises(git_local.Rejected) as e:
        git_gitlab.push(mirror, glcfg, git_local.head(mirror), ref)
    assert e.value.reason == "ref_not_allowed"


def test_no_force_push(mirror: Path, glcfg, uid: str) -> None:  # type: ignore[no-untyped-def]
    base = git_local.head(mirror)
    a = commit_on(mirror, base, {f"n/{uid}": "a\n"}, "a")
    b = commit_on(mirror, base, {f"n/{uid}": "b\n"}, "b")   # not a descendant of a
    ref = f"refs/heads/agent/t{uid}/a1"
    git_gitlab.push(mirror, glcfg, a, ref)
    with pytest.raises(git_local.Rejected) as e:
        git_gitlab.push(mirror, glcfg, b, ref)
    assert e.value.reason == "non_fast_forward"
    assert git_gitlab.GitLabClient(glcfg).branch_sha(f"agent/t{uid}/a1") == a


@pytest.mark.parametrize("url", ["http://127.0.0.1:47343", "https://evil.example", "file:///tmp/x", "ext::sh -c id", "https://user:pw@127.0.0.1:47343"])
def test_remote_must_be_https_on_the_configured_host(glcfg, url: str) -> None:  # type: ignore[no-untyped-def]
    placeholder = "x"   # refused before any use
    with pytest.raises(ValueError):
        git_gitlab.GitLabConfig(url=url, project_id=glcfg.project_id, project_path=glcfg.project_path, token=placeholder,
                                ca_file=glcfg.ca_file, allowed_hosts=("gitlab.ccs4.test", "127.0.0.1"))
    with pytest.raises(ValueError):
        git_gitlab.GitLabConfig(url=glcfg.url, project_id=1, project_path="../other", token=placeholder, ca_file=glcfg.ca_file)


def test_wrong_ca_is_refused_for_api_and_git(tmp_path: Path, glcfg, rogue_ca: str) -> None:  # type: ignore[no-untyped-def]
    bad = git_gitlab.GitLabConfig(url=glcfg.url, project_id=glcfg.project_id, project_path=glcfg.project_path, token=glcfg.token, ca_file=rogue_ca)
    with pytest.raises(git_gitlab.TLSRefused):
        git_gitlab.GitLabClient(bad).branch_sha("main")
    with pytest.raises(git_gitlab.TLSRefused):
        git_gitlab.ensure_mirror(tmp_path / "g2", "p1", bad)


def test_merge_is_fast_forward_push_with_read_back_and_target_race(mirror: Path, glcfg, uid: str) -> None:  # type: ignore[no-untyped-def]
    """G4-006: a candidate built on an old target is never merged."""
    client = git_gitlab.GitLabClient(glcfg)
    target = git_gitlab.fetch_main(mirror, glcfg)
    c1 = commit_on(mirror, target, {f"race/{uid}-1.txt": "1\n"}, "c1")
    c2 = commit_on(mirror, target, {f"race/{uid}-2.txt": "2\n"}, "c2")   # also built on `target`
    git_gitlab.push(mirror, glcfg, c1, f"refs/heads/cc/candidate/t{uid}/1")
    git_gitlab.push(mirror, glcfg, c2, f"refs/heads/cc/candidate/u{uid}/1")
    m = git_gitlab.merge_push(mirror, glcfg, c1, target, git_local.tree_of(mirror, c1))
    assert m["merged_sha"] == c1 and client.branch_sha("main") == c1
    with pytest.raises(git_local.TargetMoved) as e:
        git_gitlab.merge_push(mirror, glcfg, c2, target, git_local.tree_of(mirror, c2))
    assert e.value.current == c1
    assert client.branch_sha("main") == c1
    # replay of the first merge is idempotent (already merged), nothing moves
    assert git_gitlab.merge_push(mirror, glcfg, c1, target, git_local.tree_of(mirror, c1))["already_merged"] is True


def test_candidate_pipeline_status_is_read_back(mirror: Path, glcfg, uid: str) -> None:  # type: ignore[no-untyped-def]
    """G4-004 groundwork: the sandbox CI runs on candidate branches; a failing test fails the pipeline."""
    target = git_gitlab.fetch_main(mirror, glcfg)
    bad = commit_on(mirror, target, {f"tests/fail_{uid}.sh": "#!/bin/sh\nexit 1\n"}, "test: failing")
    ref = f"cc/candidate/t{uid}/1"
    git_gitlab.push(mirror, glcfg, bad, f"refs/heads/{ref}")
    client = git_gitlab.GitLabClient(glcfg)
    deadline = time.time() + 300
    p = None
    while time.time() < deadline:
        p = client.latest_pipeline(ref, bad)
        if p and p["status"] in git_gitlab.FINAL_PIPELINE_STATES:
            break
        time.sleep(3)
    assert p is not None and p["sha"] == bad and p["status"] == "failed"
