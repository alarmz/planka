"""G4-005 Git 外部副作用去重 (FR-G4-005, owner W6, profile sandbox, terminal; ADR-0018 §4, SPEC §5.1/§6.2).
Given 可注入 Git API timeout; When 建立 MR 後丟失 response、重送 operation; Then reconcile 只找到一 MR，不重複建立或 force push。"""
from __future__ import annotations

import uuid
from pathlib import Path

import httpx
from cc_engine.adapters import git_gitlab, git_local
from cc_testkit import gitlab as kit

C = "G4-005"


class LoseCreateResponse(httpx.BaseTransport):
    """Fault seam: GitLab creates the MR, then the response is lost (read timeout)."""

    def __init__(self, inner: httpx.BaseTransport) -> None:
        self.inner, self.lost = inner, 0

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        resp = self.inner.handle_request(request)
        if request.method == "POST" and request.url.path.endswith("/merge_requests") and self.lost == 0:
            resp.read()
            self.lost += 1
            raise httpx.ReadTimeout("injected: response lost after create", request=request)
        return resp


def test_G4_005_lost_mr_response_and_replayed_operation_leave_one_mr_and_no_force_push(tmp_path: Path, record) -> None:
    cfg = kit.config()
    repo = git_gitlab.ensure_mirror(tmp_path / "git", "g4-005", cfg)
    uid = uuid.uuid4().hex[:10]
    branch, op_key = f"agent/t{uid}/a1", f"mr:a1-{uid}"
    base = git_local.head(repo)
    head = kit.commit_on(repo, base, {f"notes/{uid}.md": "change\n"}, f"feat: {uid}")
    record(C, "agent branch pushed by the broker", git_gitlab.push(repo, cfg, head, f"refs/heads/{branch}") == head)

    fault = LoseCreateResponse(httpx.HTTPTransport(verify=cfg.ssl_context()))
    mr, how = git_gitlab.GitLabClient(cfg, transport=fault).ensure_mr(branch, "main", f"G4-005 {uid}", op_key=op_key)
    record(C, "the create response was lost (fault injected once)", fault.lost == 1, {"lost": fault.lost})
    record(C, "the broker reconciled by operation key instead of failing or re-creating", how == "reconciled", {"how": how})

    client = git_gitlab.GitLabClient(cfg)
    again, how2 = client.ensure_mr(branch, "main", f"G4-005 {uid}", op_key=op_key)   # the operation replayed
    record(C, "replaying the operation finds the same MR", (how2, again["iid"]) == ("existing", mr["iid"]), {"how": how2})
    mrs = client.mrs_for(branch)
    record(C, "exactly one MR exists for the branch", [m["iid"] for m in mrs] == [mr["iid"]], {"iids": [m["iid"] for m in mrs]})
    record(C, "the MR carries the operation marker", git_gitlab.GitLabClient.marker(op_key) in (mrs[0].get("description") or ""))

    other = kit.commit_on(repo, base, {f"notes/{uid}.md": "rewritten\n"}, "not a descendant")
    try:
        git_gitlab.push(repo, cfg, other, f"refs/heads/{branch}")
        refused = False
    except git_local.Rejected as e:
        refused = e.reason == "non_fast_forward"
    record(C, "a non-fast-forward push to the branch is refused (no force push)", refused)
    record(C, "the remote branch still points at the original commit", client.branch_sha(branch) == head)
    assert fault.lost == 1 and how == "reconciled" and how2 == "existing" and len(mrs) == 1 and refused and client.branch_sha(branch) == head
