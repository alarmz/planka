"""ADR-0013 §1: local Git broker of the fake profile (SPEC §7, ADR-0008). Real git in tmp repos, no mocks.
TDD RED: cc_engine.adapters.git_local does not exist before the GREEN phase; imports are lazy."""
from __future__ import annotations

import base64
import hashlib
import json
import os
import subprocess
import uuid
from pathlib import Path

import pytest

ENV = {**{k: os.environ[k] for k in ("PATH", "LANG") if k in os.environ}, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
       "HOME": "/nonexistent", "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x.invalid", "GIT_COMMITTER_NAME": "t",
       "GIT_COMMITTER_EMAIL": "t@x.invalid"}


def gl():
    from cc_engine.adapters import git_local
    return git_local


def git(*args: str, cwd: Path) -> str:
    return subprocess.run(["git", *args], cwd=cwd, env=ENV, check=True, capture_output=True, text=True).stdout.strip()


@pytest.fixture()
def repo(tmp_path: Path) -> Path:
    return gl().ensure_repo(tmp_path / "git", str(uuid.uuid4()))


def work(tmp_path: Path, repo: Path, base: str, files: dict[str, str | None], name: str = "ws") -> tuple[str, bytes]:
    """A dev workspace at `base` with `files` written (None = delete), committed; returns (head, bundle base..HEAD)."""
    ws = tmp_path / name
    git("clone", "-q", str(repo), str(ws), cwd=tmp_path)
    git("checkout", "-q", "--detach", base, cwd=ws)
    for rel, body in files.items():
        p = ws / rel
        if body is None:
            p.unlink()
        else:
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(body)
    git("add", "-A", cwd=ws)
    git("commit", "-q", "-m", "change", cwd=ws)
    head = git("rev-parse", "HEAD", cwd=ws)
    out = tmp_path / f"{name}.bundle"
    git("bundle", "create", "-q", str(out), f"{base}..HEAD", cwd=ws)
    return head, out.read_bytes()


def imp(repo: Path, data: bytes, base: str, head: str, **kw):
    return gl().import_bundle(repo, task_id=kw.pop("task_id", "t1"), attempt_id=kw.pop("attempt_id", "a1"), data=data,
                              sha256=kw.pop("sha256", hashlib.sha256(data).hexdigest()), base_sha=base, head_sha=head, **kw)


# ------------------------------------------------------------------ repo
def test_ensure_repo_creates_a_bare_repo_with_a_seed_main(tmp_path: Path):
    r = gl().ensure_repo(tmp_path / "git", "p1")
    assert (r / "HEAD").is_file() and git("rev-parse", "--is-bare-repository", cwd=r) == "true"
    main = gl().head(r)
    assert len(main) == 40
    files = set(git("ls-tree", "-r", "--name-only", main, cwd=r).splitlines())
    assert {"README.md", ".cc/smoke.json"} <= files
    assert json.loads(git("show", f"{main}:.cc/smoke.json", cwd=r))["required_paths"] == ["README.md"]
    assert gl().ensure_repo(tmp_path / "git", "p1") == r and gl().head(r) == main  # idempotent


def test_repo_path_refuses_names_that_escape_the_root(tmp_path: Path):
    for bad in ("../x", "a/b", "", ".."):
        with pytest.raises(ValueError):
            gl().repo_path(tmp_path, bad)


def test_source_bundle_contains_the_requested_commit(tmp_path: Path, repo: Path):
    main = gl().head(repo)
    data = gl().source_bundle(repo, "refs/heads/main")
    b = tmp_path / "s.bundle"
    b.write_bytes(data)
    ws = tmp_path / "clone"
    git("clone", "-q", str(b), str(ws), cwd=tmp_path)
    assert git("rev-parse", "HEAD", cwd=ws) == main


# ------------------------------------------------------------------ broker import (SPEC §7)
def test_import_accepts_a_descendant_of_base_into_the_agent_ref(tmp_path: Path, repo: Path):
    base = gl().head(repo)
    head, data = work(tmp_path, repo, base, {"src/a.txt": "hello\n"})
    ref = imp(repo, data, base, head, task_id="T", attempt_id="A")
    assert ref == "refs/heads/agent/T/A"
    assert git("rev-parse", ref, cwd=repo) == head
    assert not git("for-each-ref", "refs/cc/quarantine", cwd=repo)  # quarantine always cleaned
    assert gl().head(repo) == base  # main untouched by an import


@pytest.mark.parametrize(("case", "reason"), [
    ("sha256", "bundle_digest_mismatch"),
    ("size", "bundle_too_large"),
    ("head", "head_mismatch"),
    ("garbage", "bundle_invalid"),
])
def test_import_rejects_bad_bundles(tmp_path: Path, repo: Path, case: str, reason: str):
    base = gl().head(repo)
    head, data = work(tmp_path, repo, base, {"src/a.txt": "x\n"})
    kw: dict = {}
    if case == "sha256":
        kw["sha256"] = "0" * 64
    elif case == "size":
        kw["max_bytes"] = 10
    elif case == "head":
        head = "f" * 40
    else:
        data = b"not a bundle"
    with pytest.raises(gl().Rejected) as e:
        imp(repo, data, base, head, **kw)
    assert e.value.reason == reason
    assert not git("for-each-ref", "refs/cc/quarantine", "refs/heads/agent", cwd=repo)


def test_import_rejects_a_head_that_does_not_descend_from_base(tmp_path: Path, repo: Path):
    base = gl().head(repo)
    head1, data1 = work(tmp_path, repo, base, {"a.txt": "1\n"}, "w1")
    imp(repo, data1, base, head1, attempt_id="A1")
    # built on the seed, but declared against head1: head is not a descendant of the declared base
    head2, data2 = work(tmp_path, repo, base, {"b.txt": "2\n"}, "w2")
    with pytest.raises(gl().Rejected) as e:
        imp(repo, data2, head1, head2, attempt_id="A2")
    assert e.value.reason == "not_descendant"
    with pytest.raises(gl().Rejected) as e2:  # a base the broker never had
        imp(repo, data2, "e" * 40, head2, attempt_id="A3")
    assert e2.value.reason == "base_unknown"


def test_import_rejects_an_empty_change(tmp_path: Path, repo: Path):
    base = gl().head(repo)
    with pytest.raises(gl().Rejected) as e:
        imp(repo, b"", base, base)
    assert e.value.reason in ("no_changes", "bundle_invalid")


@pytest.mark.parametrize(("files", "reason"), [
    ({".cc/smoke.json": '{"required_paths": []}'}, "protected_path"),
    ({".gitlab-ci.yml": "x: 1\n"}, "protected_path"),
    ({".gitmodules": "[submodule]\n"}, "protected_path"),
    # internal review S9/E11: git quotes non-ASCII paths unless -z is used; the check must see the real path
    ({".cc/é.json": "{}\n"}, "protected_path"),
    ({".cc/a\tb": "x\n"}, "protected_path"),
])
def test_import_rejects_protected_paths(tmp_path: Path, repo: Path, files: dict, reason: str):
    base = gl().head(repo)
    head, data = work(tmp_path, repo, base, files)
    with pytest.raises(gl().Rejected) as e:
        imp(repo, data, base, head)
    assert e.value.reason == reason


def test_import_rejects_symlinks_and_gitlinks(tmp_path: Path, repo: Path):
    base = gl().head(repo)
    ws = tmp_path / "ws"
    git("clone", "-q", str(repo), str(ws), cwd=tmp_path)
    (ws / "link").symlink_to("/etc/passwd")
    git("add", "-A", cwd=ws)
    git("commit", "-q", "-m", "symlink", cwd=ws)
    head = git("rev-parse", "HEAD", cwd=ws)
    git("bundle", "create", "-q", str(tmp_path / "l.bundle"), f"{base}..HEAD", cwd=ws)
    with pytest.raises(gl().Rejected) as e:
        imp(repo, (tmp_path / "l.bundle").read_bytes(), base, head, attempt_id="L")
    assert e.value.reason == "symlink"
    ws2 = tmp_path / "ws2"
    git("clone", "-q", str(repo), str(ws2), cwd=tmp_path)
    git("update-index", "--add", "--cacheinfo", f"160000,{base},vendor/sub", cwd=ws2)
    git("commit", "-q", "-m", "gitlink", cwd=ws2)
    head2 = git("rev-parse", "HEAD", cwd=ws2)
    git("bundle", "create", "-q", str(tmp_path / "g.bundle"), f"{base}..HEAD", cwd=ws2)
    with pytest.raises(gl().Rejected) as e2:
        imp(repo, (tmp_path / "g.bundle").read_bytes(), base, head2, attempt_id="G")
    assert e2.value.reason == "gitlink"


# ------------------------------------------------------------------ candidate (ADR-0008)
def test_candidate_is_the_head_when_main_has_not_moved(tmp_path: Path, repo: Path):
    base = gl().head(repo)
    head, data = work(tmp_path, repo, base, {"a.txt": "1\n"})
    imp(repo, data, base, head)
    c = gl().make_candidate(repo, "T", head)
    assert c["candidate_sha"] == head and c["target_sha"] == base
    assert c["tree"] == git("rev-parse", f"{head}^{{tree}}", cwd=repo)
    assert git("rev-parse", "refs/cc/candidates/T", cwd=repo) == head


def test_candidate_is_a_merge_commit_when_main_moved(tmp_path: Path, repo: Path):
    base = gl().head(repo)
    h1, d1 = work(tmp_path, repo, base, {"a.txt": "1\n"}, "w1")
    h2, d2 = work(tmp_path, repo, base, {"b.txt": "2\n"}, "w2")
    imp(repo, d1, base, h1, task_id="T1", attempt_id="A1")
    imp(repo, d2, base, h2, task_id="T2", attempt_id="A2")
    c1 = gl().make_candidate(repo, "T1", h1)
    gl().merge(repo, c1["candidate_sha"], c1["target_sha"], c1["tree"])
    c2 = gl().make_candidate(repo, "T2", h2)
    assert c2["target_sha"] == h1
    parents = git("rev-list", "--parents", "-n", "1", c2["candidate_sha"], cwd=repo).split()[1:]
    assert parents == [h1, h2]
    files = set(git("ls-tree", "-r", "--name-only", c2["candidate_sha"], cwd=repo).splitlines())
    assert {"a.txt", "b.txt", "README.md"} <= files


def test_candidate_conflict_is_reported_not_resolved(tmp_path: Path, repo: Path):
    base = gl().head(repo)
    h1, d1 = work(tmp_path, repo, base, {"README.md": "one\n"}, "w1")
    h2, d2 = work(tmp_path, repo, base, {"README.md": "two\n"}, "w2")
    imp(repo, d1, base, h1, task_id="T1", attempt_id="A1")
    imp(repo, d2, base, h2, task_id="T2", attempt_id="A2")
    c1 = gl().make_candidate(repo, "T1", h1)
    gl().merge(repo, c1["candidate_sha"], c1["target_sha"], c1["tree"])
    with pytest.raises(gl().Conflict):
        gl().make_candidate(repo, "T2", h2)
    assert gl().head(repo) == c1["candidate_sha"]


# ------------------------------------------------------------------ merge + post-merge smoke (SPEC §5 DONE, §7)
def test_merge_is_compare_and_swap_and_read_back(tmp_path: Path, repo: Path):
    base = gl().head(repo)
    head, data = work(tmp_path, repo, base, {"a.txt": "1\n"})
    imp(repo, data, base, head)
    c = gl().make_candidate(repo, "T", head)
    m = gl().merge(repo, c["candidate_sha"], c["target_sha"], c["tree"])
    assert m == {"merged_sha": head, "tree": c["tree"], "target_before": base, "already_merged": False}
    assert gl().head(repo) == head
    # replay after a lost DB commit: main already is the candidate -> read back only
    assert gl().merge(repo, c["candidate_sha"], c["target_sha"], c["tree"])["already_merged"] is True


def test_merge_refuses_a_stale_target(tmp_path: Path, repo: Path):
    base = gl().head(repo)
    h1, d1 = work(tmp_path, repo, base, {"a.txt": "1\n"}, "w1")
    h2, d2 = work(tmp_path, repo, base, {"b.txt": "2\n"}, "w2")
    imp(repo, d1, base, h1, task_id="T1", attempt_id="A1")
    imp(repo, d2, base, h2, task_id="T2", attempt_id="A2")
    c1 = gl().make_candidate(repo, "T1", h1)
    c2 = gl().make_candidate(repo, "T2", h2)  # both built on the seed
    gl().merge(repo, c1["candidate_sha"], c1["target_sha"], c1["tree"])
    with pytest.raises(gl().TargetMoved):
        gl().merge(repo, c2["candidate_sha"], c2["target_sha"], c2["tree"])
    assert gl().head(repo) == h1


def test_merge_refuses_a_tree_that_differs_from_the_validated_one(tmp_path: Path, repo: Path):
    base = gl().head(repo)
    head, data = work(tmp_path, repo, base, {"a.txt": "1\n"})
    imp(repo, data, base, head)
    c = gl().make_candidate(repo, "T", head)
    with pytest.raises(gl().GitError):
        gl().merge(repo, c["candidate_sha"], c["target_sha"], "0" * 40)
    assert gl().head(repo) == base


def test_smoke_passes_on_a_good_merge(tmp_path: Path, repo: Path):
    base = gl().head(repo)
    head, data = work(tmp_path, repo, base, {"a.txt": "1\n"})
    imp(repo, data, base, head)
    c = gl().make_candidate(repo, "T", head)
    gl().merge(repo, c["candidate_sha"], c["target_sha"], c["tree"])
    s = gl().smoke(repo, base)
    assert s["status"] == "pass", s
    assert {x["name"] for x in s["checks"]} == {"required_paths", "history_kept", "connectivity"}


def test_smoke_fails_when_a_required_path_is_gone(tmp_path: Path, repo: Path):
    base = gl().head(repo)
    head, data = work(tmp_path, repo, base, {"README.md": None})
    imp(repo, data, base, head)
    c = gl().make_candidate(repo, "T", head)
    gl().merge(repo, c["candidate_sha"], c["target_sha"], c["tree"])
    s = gl().smoke(repo, base)
    assert s["status"] == "fail"
    assert [x for x in s["checks"] if x["name"] == "required_paths"][0]["ok"] is False


def test_bundle_b64_round_trip_helper():
    raw = b"\x00\x01abc"
    assert gl().b64decode_bounded(base64.b64encode(raw).decode(), 100) == raw
    with pytest.raises(gl().Rejected):
        gl().b64decode_bounded(base64.b64encode(raw).decode(), 2)
    with pytest.raises(gl().Rejected):
        gl().b64decode_bounded("***", 100)


# ------------------------------------------------------------------ E7 (internal review): git merged, DB commit lost
def test_contains_reports_whether_main_already_holds_a_commit(tmp_path: Path, repo: Path):
    base = gl().head(repo)
    head, data = work(tmp_path, repo, base, {"a.txt": "1\n"})
    imp(repo, data, base, head)
    c = gl().make_candidate(repo, "T", head)
    assert gl().contains(repo, c["candidate_sha"]) is False
    gl().merge(repo, c["candidate_sha"], c["target_sha"], c["tree"])
    assert gl().contains(repo, c["candidate_sha"]) is True


def test_merge_replay_after_another_merge_landed_on_top_is_already_merged_not_target_moved(tmp_path: Path, repo: Path):
    """Task 1 merged in git but its DB commit was lost; task 2 then merged on top. Replaying task 1 must not rebuild it."""
    base = gl().head(repo)
    h1, d1 = work(tmp_path, repo, base, {"a.txt": "1\n"}, "w1")
    h2, d2 = work(tmp_path, repo, base, {"b.txt": "2\n"}, "w2")
    imp(repo, d1, base, h1, task_id="T1", attempt_id="A1")
    imp(repo, d2, base, h2, task_id="T2", attempt_id="A2")
    c1 = gl().make_candidate(repo, "T1", h1)
    gl().merge(repo, c1["candidate_sha"], c1["target_sha"], c1["tree"])
    c2 = gl().make_candidate(repo, "T2", h2)
    gl().merge(repo, c2["candidate_sha"], c2["target_sha"], c2["tree"])
    m = gl().merge(repo, c1["candidate_sha"], c1["target_sha"], c1["tree"])
    assert m["already_merged"] is True and m["merged_sha"] == c1["candidate_sha"] and m["target_before"] == base
    assert gl().head(repo) == c2["candidate_sha"], "a replay never moves main"
