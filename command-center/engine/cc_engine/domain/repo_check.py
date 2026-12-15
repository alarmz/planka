"""測試連線 (ADR-0019 §2.4): read-only checks of one repo target, item by item. Runs with no DB transaction open (network).

Each check is pass / fail / skipped with a short reason. Nothing secret is ever put in a result: GitLab error bodies are not
copied, only status codes and the names GitLab itself shows (user name, project path).
"""
from __future__ import annotations

import urllib.parse
from datetime import UTC, datetime
from typing import Any

import httpx

from cc_engine.adapters import git_gitlab

ORDER = ("tls", "token", "project", "permission", "main_protected", "webhook", "ci")
HOOK_PATH = "/api/v1/integrations/gitlab/webhook"
MAINTAINER = 40


def _level(perms: dict[str, Any] | None) -> int:
    best = 0
    for k in ("project_access", "group_access"):
        v = (perms or {}).get(k) or {}
        best = max(best, int(v.get("access_level") or 0))
    return best


def check(cfg: git_gitlab.GitLabConfig, transport: httpx.BaseTransport | None = None) -> dict[str, Any]:
    out: dict[str, dict[str, str]] = {n: {"name": n, "status": "skipped", "detail": ""} for n in ORDER}

    def done(name: str, ok: bool, detail: str) -> bool:
        out[name] = {"name": name, "status": "pass" if ok else "fail", "detail": detail}
        return ok

    def result() -> dict[str, Any]:
        checks = [out[n] for n in ORDER]
        return {"ok": all(c["status"] == "pass" for c in checks), "checks": checks, "checked_at": datetime.now(UTC).isoformat()}

    cl = git_gitlab.GitLabClient(cfg, transport=transport, timeout=10.0)
    pid = cfg.project_id
    try:
        user = cl.request("GET", "/user")
    except git_gitlab.TLSRefused:
        done("tls", False, "憑證無法用設定的 CA 驗證")
        return result()
    except git_gitlab.Unavailable as e:
        done("tls", False, f"連不到 GitLab：{str(e)[:120]}")
        return result()
    except git_gitlab.GitLabError as e:
        done("tls", True, "憑證驗證通過")
        done("token", False, f"token 無效或權限不足（HTTP {e.status}）")
        return result()
    done("tls", True, "憑證驗證通過")
    done("token", True, f"broker 身分：{user.get('username', '?')}")

    try:
        proj = cl.request("GET", f"/projects/{pid}", allow_404=True)
        if proj is None:
            done("project", False, f"找不到 GitLab project {pid}（或 broker 看不到）")
            return result()
        path = str(proj.get("path_with_namespace") or "")
        if not done("project", path == cfg.project_path, f"project {pid} = {path}" if path == cfg.project_path
                    else f"project {pid} 的路徑是 {path}，不是設定的 {cfg.project_path}"):
            return result()
        lvl = _level(proj.get("permissions"))
        done("permission", lvl >= MAINTAINER, f"broker 權限等級 {lvl}（需要 Maintainer 40 以上）")

        pb = cl.request("GET", f"/projects/{pid}/protected_branches/main", allow_404=True)
        if pb is None:
            done("main_protected", False, "main 沒有受保護")
        elif pb.get("allow_force_push"):
            done("main_protected", False, "main 允許 force push")
        elif any(int(a.get("access_level") or 0) < MAINTAINER for a in pb.get("push_access_levels") or []):
            done("main_protected", False, "Maintainer 以下的人也能推 main")
        else:
            done("main_protected", True, "main 受保護，禁止 force push")

        hooks = cl.request("GET", f"/projects/{pid}/hooks", allow_404=True) or []
        ours = [h for h in hooks if urllib.parse.urlsplit(str(h.get("url") or "")).path == HOOK_PATH]
        if not ours:
            done("webhook", False, "沒有指向 Command Center 的 webhook")
        elif not any(h.get("pipeline_events") for h in ours):
            done("webhook", False, "webhook 沒有開 pipeline events")
        else:
            done("webhook", True, "webhook 已設定（pipeline events）")

        ci = cl.request("GET", f"/projects/{pid}/repository/files/.gitlab-ci.yml", params={"ref": "main"}, allow_404=True)
        done("ci", ci is not None, "main 有 .gitlab-ci.yml" if ci is not None else "main 沒有 .gitlab-ci.yml")
    except git_gitlab.GitLabError as e:
        failed = next((n for n in ORDER if out[n]["status"] == "skipped"), "ci")
        done(failed, False, f"GitLab 回應錯誤（HTTP {e.status}）" if e.status else "GitLab 暫時無法連線")
    return result()
