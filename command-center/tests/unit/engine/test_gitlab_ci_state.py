"""ADR-0018 §4 (G4-009): CI state per candidate only moves forward, whatever order webhook and poll deliver it in."""
from __future__ import annotations

import pytest
from cc_engine.adapters import git_gitlab, git_local
from cc_engine.domain.gitlab_flow import accept_pipeline, retryable


def cur(pid: int, status: str) -> dict[str, object]:
    return {"pipeline_id": pid, "status": status}


@pytest.mark.parametrize(("current", "pid", "status", "ok"), [
    (None, 7, "pending", True),                        # first knowledge
    (cur(7, "pending"), 7, "running", True),           # forward
    (cur(7, "running"), 7, "success", True),           # final
    (cur(7, "running"), 7, "pending", False),          # a late 'pending' after 'running'
    (cur(7, "success"), 7, "running", False),          # replayed old event after the final state
    (cur(7, "failed"), 7, "pending", False),
    (cur(7, "success"), 7, "success", False),          # duplicate: no change
    (cur(7, "success"), 6, "failed", False),           # an older pipeline never overwrites a newer one
    (cur(7, "failed"), 8, "pending", True),            # a newer pipeline (retry) replaces it
    (cur(7, "failed"), 7, "success", True),            # GitLab retried jobs of the same pipeline: final -> final
    (cur(7, "running"), 7, "canceled", True),
])
def test_accept_pipeline(current: dict[str, object] | None, pid: int, status: str, ok: bool) -> None:
    assert accept_pipeline(current, pid, status) is ok


@pytest.mark.parametrize(("exc", "ok"), [
    (git_gitlab.Unavailable("timeout"), True),
    (git_gitlab.GitLabError("GitLab POST 502: bad gateway", 502), True),
    (git_gitlab.GitLabError("GitLab POST 429: slow down", 429), True),
    (git_gitlab.GitLabError('GitLab POST 400: {"message":{"source_branch":["does not exist"]}}', 400), True),
    (git_gitlab.GitLabError("GitLab POST 403: forbidden", 403), False),
    (git_gitlab.GitLabError("GitLab POST 400: invalid", 400), False),
    (git_gitlab.TLSRefused("bad CA"), False),
    (git_local.Rejected("ref_not_allowed"), False),
    (git_local.GitError("candidate tree differs"), False),
])
def test_retryable(exc: Exception, ok: bool) -> None:
    """ADR-0018 §4: only an unknown outcome or a transient server state is retried; TLS/permission/rejections need a human."""
    assert retryable(exc) is ok
