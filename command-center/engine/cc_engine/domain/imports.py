"""Import an existing project (ADR-0024, F5): a seven-step wizard whose state lives in engine.project_imports.

Every step can be run again and never creates anything twice; the state of a step is read from what exists (the project,
its board binding, its repository binding, its agents, the planning request of step 7) wherever it can be, and only the
person's own decisions (grants, agents, first spec) are recorded in `steps`. A failed assessment item never blocks the next
step: it carries its consequence.

Who may do what (checked again on every request, reads included):
- start and run steps 1-5 and 7: the person who started the import, while they still hold project_creator or repo_admin;
  steps 4, 5 and 7 also need owner on the project (the same rule as the project's own Repository and member pages);
- step 6 (agents): fleet_admin. Everyone else sees "請管理員完成" and can go on with the other steps;
- see an import: repo_admin (every import); its starter while they may still import or hold a grant on its project;
  fleet_admin sees only what finishing step 6 needs (fleet_view: project name, agents, step 6) and nothing else.
The wizard never creates GitLab projects, pushes code or changes branches, MRs or tags (ADR-0024 §2.2): step 2 only reads,
and no text read from the repository is ever stored or returned: a test command is reported as a fixed tool name.
"""
from __future__ import annotations

import base64
import binascii
import json
import re
import urllib.parse
import uuid
from collections.abc import Iterable
from datetime import UTC, datetime
from typing import Any

import httpx
import psycopg
from psycopg.types.json import Jsonb

from cc_engine.adapters import git_gitlab
from cc_engine.config import Settings
from cc_engine.db.conn import Conn, must
from cc_engine.domain import access as project_access
from cc_engine.domain import board_factory, fleet, planning, repo_check, repos, service, users
from cc_engine.domain.errors import ApiError, conflict, not_found

STEP_KEYS = ("repo", "assess", "board", "repository", "grants", "agents", "spec")
ASSESS_ITEMS = ("has_main", "main_protected", "has_ci", "has_test_command", "repo_size", "open_mrs")
ITEM_STATUSES = ("pass", "fail", "warn", "unknown")
REQUIRED_CAPS = ("dev", "review", "validation")
LIST_KEYS = ("backlog", "ready", "running", "waiting", "review", "done")
PROJECT_ROLES = ("owner", "operator", "viewer")
# 測試連線 items that say the repo can be reached at all (repo_check.ORDER plus the secrets check of repos.run_check): enough to
# choose the target in step 1. permission / main_protected / webhook / ci only matter for binding it (step 4).
CONNECTION_CHECKS = ("secrets", "tls", "token", "project")
LARGE_REPO = 1024 ** 3
FILE_LIMIT = 200_000
MR_PAGE = 100
MR_PAGES = 5   # A full fifth page gives a lower bound without a sixth request.
LIST_PAGE = 50
LOW_ACCESS = "Maintainer 以下的人也能推 main"
FORCE_PUSH = "main 允許 force push"
UNPROTECTED = "main 沒有受保護"
NO_MAIN = "沒有 main 分支"
GITLAB_ERROR = "GitLab 回應錯誤"
PROJECT_MISSING = "找不到 GitLab project（或 broker 看不到）"
CONFIG_ERROR = "repo 連線設定無效或 secret 檔案不可用：請 repo_admin 到 Repo 設定執行測試連線"
OFFLINE = "連不到 GitLab，請稍後重跑評估"
TLS_ERROR = "GitLab 憑證無法用設定的 CA 驗證"
FIRST_TASK = "建議第一個任務：補 CI 與基本測試（.gitlab-ci.yml 加上一個會跑測試的指令）"
CONSEQUENCE = {
    "has_main": "沒有 main：agent 的工作沒有合併目標，無法開始開發",
    "main_protected": "main 沒有受保護：人或工具可以直接推上 main，繞過審查與驗證",
    "has_ci": "沒有 CI：驗證階段無法自動驗證，合併前只能靠人工確認",
    "has_test_command": "找不到測試指令：agent 無法自我檢查，驗證只能靠人工",
    "repo_size": "repo 很大：第一次建立 mirror 與 agent 工作目錄會很慢",
    "open_mrs": "既有未合併的 MR 不由系統處理；合併時可能與 agent 的工作衝突",
}
NEEDS_BOARD = "先完成第 3 步：建看板"
NEEDS_ADMIN = "請管理員完成（需要 fleet_admin）"
NOT_CHECKED = "這個 repo target 還沒有執行測試連線：請 repo_admin 先到 Repo 設定執行測試連線"
BOARD_UNAVAILABLE = ("這個看板不能用：它不存在、你在 Planka 上不是它可以編輯的成員（或你的帳號沒有連結 Planka 身分），"
                     "或 Command Center 的 Planka service user 不是它的成員")
NO_PLAN_AGENT = "這個專案沒有可接規劃工作的 plan agent：請管理員在第 6 步指派一個具備 plan 能力的 agent，否則 AI 起草不會開始"
ADDITIVE = True   # steps 5 and 6 only add or change: a person or agent left out of a later request keeps their access

# ---------------------------------------------------------------- step 2: test commands, reported as fixed tool names only
_B = r"(?<![\w./-])"
_TOOLS = tuple((re.compile(_B + p), name) for p, name in (
    (r"(?:python3? -m )?pytest\b", "pytest"), (r"python3? -m unittest\b", "unittest"),
    (r"npm(?: run)? test\b", "npm test"), (r"pnpm(?: run)? test\b", "pnpm test"), (r"yarn(?: run)? test\b", "yarn test"),
    (r"go test\b", "go test"), (r"cargo test\b", "cargo test"), (r"(?:\./)?mvnw?\b[^\n]*\b(?:test|verify)\b", "mvn"),
    (r"(?:\./)?gradlew?\b[^\n]*\btest\b", "gradle"), (r"make test\b", "make test"), (r"dotnet test\b", "dotnet test"),
    (r"tox\b", "tox"), (r"ctest\b", "ctest"), (r"phpunit\b", "phpunit"), (r"(?:bundle exec )?rspec\b", "rspec")))
TEST_TOOLS = tuple(dict.fromkeys(name for _, name in _TOOLS))
_SCRIPT_KEY = re.compile(r"^(\s*)(?:-\s+)?(?:script|before_script|after_script)\s*:(.*)$")
_BLOCK = re.compile(r"[|>][+-]?\d*")


def board_key(import_id: Any) -> str:
    """The board_factory key of an import: re-running step 3 returns the same project."""
    return f"import:{import_id}"


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _tool(text: str) -> str | None:
    """The tool a command line runs, as one of TEST_TOOLS (the earliest in the line), never the line itself."""
    found = [(m.start(), name) for rx, name in _TOOLS if (m := rx.search(text))]
    return min(found)[1] if found else None


def _uncomment(line: str) -> str:
    if line.lstrip().startswith("#"):
        return ""
    m = re.search(r"\s#", line)
    return (line[: m.start()] if m else line).rstrip()


def script_lines(ci: str) -> list[str]:
    """The commands of a .gitlab-ci.yml: what its script / before_script / after_script entries run (inline, flow list,
    block list or block scalar), comments removed. Descriptions, variables and other keys are not commands."""
    out: list[str] = []
    key_indent: int | None = None
    for raw in ci.splitlines():
        line = _uncomment(raw)
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip())
        body = line.strip()
        if key_indent is not None and (indent > key_indent or (indent == key_indent and body.startswith("- "))):
            item = body[2:].strip() if body.startswith("- ") else body
            if item and not _BLOCK.fullmatch(item):
                out.append(item)
            continue
        key_indent = None
        m = _SCRIPT_KEY.match(line)
        if m:
            key_indent = len(m.group(1))
            rest = m.group(2).strip()
            if rest and not _BLOCK.fullmatch(rest):
                out.append(rest)
    return out


def find_test_command(ci: str | None, package_json: str | None, makefile: str | None) -> str | None:
    """The test tool the repo already uses (one of TEST_TOOLS): one its CI scripts run, else `npm test` / `make test` when
    those are defined. Only the tool name is returned: arguments may carry anything (RE5-1)."""
    for line in script_lines(ci or ""):
        tool = _tool(line)
        if tool:
            return tool
    if package_json:
        try:
            scripts = json.loads(package_json).get("scripts") or {}
        except (ValueError, AttributeError):
            scripts = {}
        test = scripts.get("test") if isinstance(scripts, dict) else None
        if isinstance(test, str) and test.strip() and "no test specified" not in test:
            return "npm test"
    if makefile and re.search(r"^test\s*:", makefile, re.M):
        return "make test"
    return None


def _item(name: str, status: str, detail: str, value: Any = None) -> dict[str, Any]:
    bad = status in ("fail", "warn")
    return {"name": name, "status": status, "detail": detail, "value": value, "consequence": CONSEQUENCE[name] if bad else None}


def _incomplete(error: str) -> dict[str, Any]:
    return {"complete": False, "checked_at": _now(), "error": error, "first_task_suggestion": None,
            "items": [_item(n, "unknown", "無法評估") for n in ASSESS_ITEMS]}


def _file(cl: git_gitlab.GitLabClient, pid: int, path: str) -> str | None:
    f = cl.request("GET", f"/projects/{pid}/repository/files/{urllib.parse.quote(path, safe='')}", params={"ref": "main"}, allow_404=True)
    if not isinstance(f, dict) or not isinstance(f.get("content"), str):
        return None
    try:
        return base64.b64decode(f["content"][: FILE_LIMIT * 2]).decode("utf-8", errors="replace")[:FILE_LIMIT]
    except (binascii.Error, ValueError):
        return None


def _open_mrs(cl: git_gitlab.GitLabClient, pid: int) -> tuple[int, bool]:
    """(count, capped): every page of open MRs, up to MR_PAGES pages."""
    n, page = 0, 1
    while True:
        batch = cl.request("GET", f"/projects/{pid}/merge_requests", params={"state": "opened", "per_page": MR_PAGE, "page": page}) or []
        got = len(batch) if isinstance(batch, list) else 0
        n += got
        if got < MR_PAGE:
            return n, False
        if page >= MR_PAGES:
            return n, True
        page += 1


def _mr_detail(n: int, capped: bool) -> str:
    if n == 0:
        return "沒有未合併的 MR"
    return f"至少 {n} 個未合併的 MR" if capped else f"{n} 個未合併的 MR"


def _test_detail(tool: str | None) -> str:
    return f"測試指令：{tool}" if tool else "CI、package.json、Makefile 都沒有測試指令"


def assess(cfg: git_gitlab.GitLabConfig, transport: httpx.BaseTransport | None = None) -> dict[str, Any]:
    """Step 2 (network; call with no transaction open): GET requests only. Each item pass / fail / warn / unknown with its
    detail and, when not passed, its consequence. Only an unreachable GitLab makes the result incomplete."""
    cl = git_gitlab.GitLabClient(cfg, transport=transport, timeout=10.0)
    pid = cfg.project_id
    try:
        proj = cl.request("GET", f"/projects/{pid}", params={"statistics": "true"}, allow_404=True)
        if not isinstance(proj, dict):
            return _incomplete(PROJECT_MISSING)
        has_main = cl.request("GET", f"/projects/{pid}/repository/branches/main", allow_404=True) is not None
        out = [_item("has_main", "pass" if has_main else "fail", "有 main 分支" if has_main else NO_MAIN)]
        if not has_main:
            out += [_item("main_protected", "fail", NO_MAIN), _item("has_ci", "fail", NO_MAIN),
                    _item("has_test_command", "fail", NO_MAIN)]
        else:
            pb = cl.request("GET", f"/projects/{pid}/protected_branches/main", allow_404=True)
            if pb is None:
                out.append(_item("main_protected", "fail", UNPROTECTED))
            elif pb.get("allow_force_push"):
                out.append(_item("main_protected", "fail", FORCE_PUSH))
            elif any(int(a.get("access_level") or 0) < repo_check.MAINTAINER for a in pb.get("push_access_levels") or []):
                out.append(_item("main_protected", "fail", LOW_ACCESS))
            else:
                out.append(_item("main_protected", "pass", "main 受保護，禁止 force push"))
            ci = _file(cl, pid, ".gitlab-ci.yml")
            out.append(_item("has_ci", "pass" if ci is not None else "fail", "main 有 .gitlab-ci.yml" if ci is not None else "main 沒有 .gitlab-ci.yml"))
            tool = find_test_command(ci, _file(cl, pid, "package.json"), _file(cl, pid, "Makefile"))
            out.append(_item("has_test_command", "pass" if tool else "fail", _test_detail(tool), tool))
        size = (proj.get("statistics") or {}).get("repository_size")
        if isinstance(size, int) and not isinstance(size, bool):
            out.append(_item("repo_size", "warn" if size > LARGE_REPO else "pass", f"repo 大小 {size / 1024 / 1024:.1f} MiB", size))
        else:
            out.append(_item("repo_size", "unknown", "GitLab 沒有回報 repo 大小", None))
        n, capped = _open_mrs(cl, pid)
        out.append(_item("open_mrs", "warn" if n else "pass", _mr_detail(n, capped), n))
    except git_gitlab.TLSRefused:
        return _incomplete(TLS_ERROR)
    except git_gitlab.Unavailable:
        return _incomplete(OFFLINE)
    except git_gitlab.GitLabError as e:
        return _incomplete(f"GitLab 回應錯誤（HTTP {e.status}）" if e.status else GITLAB_ERROR)
    by = {i["name"]: i for i in out}
    weak = by["has_ci"]["status"] != "pass" or by["has_test_command"]["status"] != "pass"
    return {"complete": True, "checked_at": _now(), "error": None, "items": [by[n] for n in ASSESS_ITEMS],
            "first_task_suggestion": FIRST_TASK if weak else None}


def _int(v: Any) -> int | None:
    return v if isinstance(v, int) and not isinstance(v, bool) else None


def _text(v: Any, limit: int = 300) -> str | None:
    return v[:limit] if isinstance(v, str) else None


def _assessment_error(a: dict[str, Any]) -> str | None:
    if a.get("complete"):
        return None
    raw = a.get("error")
    if raw == "連不到 GitLab":
        return OFFLINE
    for reason in (TLS_ERROR, OFFLINE, CONFIG_ERROR, PROJECT_MISSING, GITLAB_ERROR):
        if raw == reason:
            return reason
    if isinstance(raw, str):
        match = re.fullmatch(r"GitLab 回應錯誤（HTTP ([1-5][0-9]{2})）", raw)
        if match:
            return f"GitLab 回應錯誤（HTTP {int(match[1])}）"
        if re.fullmatch(r"找不到 GitLab project [0-9]+（或 broker 看不到）", raw):
            return PROJECT_MISSING
    return "無法評估"


def _detail(name: str, status: str, value: Any, reason: Any) -> str:
    if status == "unknown":
        return "GitLab 沒有回報 repo 大小" if name == "repo_size" and reason == "GitLab 沒有回報 repo 大小" else "無法評估"
    passed = status == "pass"
    if name == "has_main":
        return "有 main 分支" if passed else NO_MAIN
    if name in ("main_protected", "has_ci", "has_test_command") and status == "fail" and reason == NO_MAIN:
        return NO_MAIN
    if name == "main_protected":
        if passed:
            return "main 受保護，禁止 force push"
        return next((r for r in (FORCE_PUSH, LOW_ACCESS) if reason == r), UNPROTECTED)
    if name == "has_ci":
        return "main 有 .gitlab-ci.yml" if passed else "main 沒有 .gitlab-ci.yml"
    if name == "has_test_command":
        return "找到測試指令" if passed and not value else _test_detail(value if passed else None)
    if name == "repo_size" and value is not None and 0 <= value < 2**63:
        return f"repo 大小 {value / 1024 / 1024:.1f} MiB"
    if name == "open_mrs" and value is not None:
        return _mr_detail(value, value >= MR_PAGE * MR_PAGES)
    return "無法評估"


def public_assessment(a: Any) -> dict[str, Any] | None:
    """An assessment rebuilt from known fields only, whatever wrote it (rows saved before RE5-1 included): the test command
    is a TEST_TOOLS name or nothing, item names and statuses are the known ones, and nothing else is copied."""
    if not isinstance(a, dict):
        return None
    by = {i.get("name"): i for i in a.get("items") or [] if isinstance(i, dict)}
    items = []
    for n in ASSESS_ITEMS:
        i = by.get(n)
        if i is None:
            continue
        status = i["status"] if i.get("status") in ITEM_STATUSES else "unknown"
        value: Any = None
        if n == "has_test_command":
            raw = i.get("value")
            value = raw if raw in TEST_TOOLS else (_tool(raw) if isinstance(raw, str) else None)
        elif n in ("repo_size", "open_mrs"):
            value = _int(i.get("value"))
        items.append(_item(n, status, _detail(n, status, value, i.get("detail")), value))
    return {"complete": bool(a.get("complete")), "checked_at": _text(a.get("checked_at"), 64), "error": _assessment_error(a),
            "first_task_suggestion": FIRST_TASK if a.get("first_task_suggestion") else None, "items": items}


def assess_target(target: dict[str, Any]) -> dict[str, Any]:
    """Step 2 for a repo target row (repos.TARGET_SQL): its connection secrets and allow-list, then assess()."""
    try:
        cfg = repos.config_for_row(target)
    except (ValueError, repos.SecretUnavailable):
        return _incomplete(CONFIG_ERROR)
    return assess(cfg)


# ---------------------------------------------------------------- step 1: which targets can be chosen
def _checks(tgt: dict[str, Any]) -> dict[str, str] | None:
    lc = tgt.get("last_check")
    if not isinstance(lc, dict) or not lc:
        return None
    return {str(c.get("name")): str(c.get("status")) for c in lc.get("checks") or [] if isinstance(c, dict)}


def target_selectable(tgt: dict[str, Any]) -> tuple[bool, str | None]:
    """Step 1: the target's 測試連線 ran and reached the project (CONNECTION_CHECKS passed, or the whole check passed).
    Items such as main protection or CI never block choosing the target (ADR-0024 §2.1): they block only step 4."""
    by = _checks(tgt)
    if by is None:
        return False, NOT_CHECKED
    if (tgt.get("last_check") or {}).get("ok"):
        return True, None
    bad = [n for n in CONNECTION_CHECKS if by.get(n) != "pass"]
    if bad:
        return False, f"這個 repo target 的測試連線沒有通過（{'、'.join(bad)}）：請 repo_admin 修正後到 Repo 設定重跑測試連線"
    return True, None


def check_summary(tgt: dict[str, Any] | None) -> dict[str, Any]:
    """For step 4: whether the whole 測試連線 passed (repos.bind requires it) and, if not, which items did not."""
    by = _checks(tgt or {})
    if by is None:
        return {"checked": False, "ok": False, "failed": []}
    ok = bool(((tgt or {}).get("last_check") or {}).get("ok"))
    return {"checked": True, "ok": ok, "failed": [] if ok else [n for n, s in by.items() if s != "pass"]}


def target_choice(t: dict[str, Any]) -> dict[str, Any]:
    ok, why = target_selectable(t)
    return {"id": str(t["id"]), "connection_name": t["connection_name"], "project_path": t["project_path"],
            "gitlab_project_id": t["gitlab_project_id"], "selectable": ok, "reason": why,
            "checked_at": _text((t.get("last_check") or {}).get("checked_at"), 64)}


# ---------------------------------------------------------------- step states
def can_take_work(agent: dict[str, Any]) -> bool:
    """fleet.HELD (draining, disabled, quarantined, auth_required) are administrator states: such an agent is assigned but
    takes no work. Offline / busy agents still count: they take work when they are back."""
    return agent.get("state") not in fleet.HELD


def missing_capabilities(cap_lists: Iterable[Iterable[str]]) -> list[str]:
    have = {c for caps in cap_lists for c in caps}
    return [c for c in REQUIRED_CAPS if c not in have]


def _step(n: int, status: str, reason: str | None = None, code: str | None = None, **extra: Any) -> dict[str, Any]:
    return {"step": n, "key": STEP_KEYS[n - 1], "status": status, "reason": reason if status != "done" else None, "code": code, **extra}


def spec_state(p: dict[str, Any] | None) -> str:
    """Where an AI draft request of step 7 is (package E3's proposal): requested / planning / needs_input / failed / drafted.
    A request that no longer exists, or that someone rejected, counts as failed, so it can be asked again."""
    if p is None:
        return "failed"
    status = p.get("status")
    if status in ("drafted", "created"):
        return "drafted"
    if status == "needs_input":
        return "needs_input"
    if status in ("pending", "planning"):
        return "planning" if p.get("active") else "requested"
    # failed, rejected, or a state this step does not know: over. Nobody will pick it up, so it can be asked again
    # (reporting it as in progress would leave the import unable to finish).
    return "failed"


SPEC_REASON = {
    "requested": "已請求 AI 起草，等待規劃 agent 領取",
    "planning": "規劃 agent 正在起草",
    "needs_input": "規劃 agent 有問題要你回答：請到提案頁回答後它會繼續",
    "failed": "AI 起草失敗：可以重新請求，或改選「我自己寫」",
}


def _spec_step(rec: dict[str, Any], facts: dict[str, Any]) -> dict[str, Any]:
    spec = rec.get("spec") or {}
    mode = spec.get("mode")
    plan_ok = bool(facts.get("plan_agent_available", True))
    extra: dict[str, Any] = {"mode": mode, "request_id": spec.get("request_id"), "spec_state": None, "revision_id": None,
                             "plan_agent_available": plan_ok, "hint": None}
    if mode == "self":
        return _step(7, "done", **extra)
    if mode != "ai":
        extra["hint"] = None if plan_ok else NO_PLAN_AGENT
        return _step(7, "todo", "尚未選擇第一份規格的寫法", **extra)
    p = facts.get("spec_request")
    state = spec_state(p)
    extra["spec_state"] = state
    if state == "drafted":
        extra["revision_id"] = str(p["revision_id"]) if p and p.get("revision_id") else None
        return _step(7, "done", **extra)
    reason = SPEC_REASON[state]
    if state == "failed" and p and p.get("reason"):
        reason = f"AI 起草失敗（{str(p['reason'])[:60]}）：可以重新請求，或改選「我自己寫」"
    extra["hint"] = None if plan_ok or state == "failed" else NO_PLAN_AGENT
    return _step(7, "todo", reason, "spec_" + state, **extra)


def _repository_step(row: dict[str, Any], facts: dict[str, Any]) -> dict[str, Any]:
    if row.get("project_id") is None:
        return _step(4, "blocked", NEEDS_BOARD, "needs_board")
    if facts.get("repo_binding") == "gitlab" and str(facts.get("repo_target_id")) == str(row["repo_target_id"]):
        return _step(4, "done")
    if facts.get("locked") and facts.get("repo_binding") is not None:
        return _step(4, "blocked", "專案已經有工作，repo 綁定不能再改", "binding_locked")
    tc = facts.get("target_check")
    if tc is not None and not tc.get("ok"):
        why = (f"綁定 repo 需要測試連線全部通過，目前沒通過：{'、'.join(tc.get('failed') or [])}" if tc.get("checked")
               else "綁定 repo 需要先執行測試連線")
        return _step(4, "blocked", f"{why}。請 repo_admin 修正後到 Repo 設定重跑測試連線", "target_not_checked")
    return _step(4, "todo", "尚未綁定這個 repo")


def steps(row: dict[str, Any], facts: dict[str, Any]) -> list[dict[str, Any]]:
    """Done / todo / blocked (with the reason) for each of the seven steps, from the import row and what exists now:
    facts = {repo_binding, repo_target_id, locked, target_check, agents: [{id, capabilities, state}], fleet_admin,
    [grants], [board_id], spec_request, plan_agent_available}."""
    rec = row.get("steps") or {}
    has_project = row.get("project_id") is not None
    a = row.get("assessment")
    out = [_step(1, "done")]
    if a is None:
        out.append(_step(2, "todo", "尚未評估"))
    elif not a.get("complete"):
        out.append(_step(2, "todo", f"上次評估沒有完成：{_assessment_error(a)}；請重跑"))
    else:
        out.append(_step(2, "done", first_task_suggestion=FIRST_TASK if a.get("first_task_suggestion") else None))
    out.append(_step(3, "done", project_id=str(row["project_id"]), board_id=facts.get("board_id"))
               if has_project else _step(3, "todo", "尚未建立或選擇看板"))
    out.append(_repository_step(row, facts))
    grants: dict[str, Any] = {"additive_only": ADDITIVE, **({"grants": facts["grants"]} if "grants" in facts else {})}
    if not has_project:
        out.append(_step(5, "blocked", NEEDS_BOARD, "needs_board", **grants))
    else:
        out.append(_step(5, "done" if "grants" in rec else "todo", "尚未指定 owner／operator／viewer", **grants))
    assigned = [{**x, "available": can_take_work(x)} for x in facts.get("agents") or []]
    available = [x for x in assigned if x["available"]]
    missing = missing_capabilities(x.get("capabilities") or [] for x in available)
    hint = f"這個專案還沒有可接工、具備 {'、'.join(missing)} 能力的 agent：任務會停在那個階段" if missing else None
    extra: dict[str, Any] = {"assigned_agents": [x for x in assigned if "id" in x], "available_agents": [x for x in available if "id" in x],
                             "missing_capabilities": missing, "hint": hint, "additive_only": ADDITIVE}
    if not has_project:
        out.append(_step(6, "blocked", NEEDS_BOARD, "needs_board", **extra))
    elif "agents" in rec:
        out.append(_step(6, "done", **extra))
    elif not facts.get("fleet_admin"):
        out.append(_step(6, "blocked", NEEDS_ADMIN, "needs_fleet_admin", **extra))
    else:
        out.append(_step(6, "todo", "尚未指定可接這個專案的 agent", **extra))
    if not has_project:
        spec = rec.get("spec") or {}
        out.append(_step(7, "blocked", NEEDS_BOARD, "needs_board", mode=spec.get("mode"), request_id=spec.get("request_id"),
                         spec_state=None, revision_id=None, plan_agent_available=bool(facts.get("plan_agent_available", True)), hint=None))
    else:
        out.append(_spec_step(rec, facts))
    return out


def fleet_view(row: dict[str, Any], st: list[dict[str, Any]], project_name: str | None) -> dict[str, Any]:
    """What a fleet_admin who did not start the import (and is not repo_admin) sees: enough to finish step 6, nothing else
    (no members, repo path or assessment)."""
    return {"id": str(row["id"]), "view": "fleet_admin", "project_id": str(row["project_id"]) if row.get("project_id") else None,
            "project_name": project_name, "steps": [s for s in st if s["key"] == "agents"]}


# ---------------------------------------------------------------- step 3: an existing board
def check_mapping_shape(mapping: Any) -> dict[str, str]:
    """The six columns (ADR-0020: 等待處理 included) each map to its own Planka list id: checked before Planka is asked."""
    if not isinstance(mapping, dict) or set(mapping) != set(LIST_KEYS):
        raise ApiError(400, "validation_failed", f"list_mapping must map exactly {', '.join(LIST_KEYS)}", {"field": "list_mapping"})
    if not all(isinstance(v, str) and re.fullmatch(r"\d{1,30}", v) for v in mapping.values()):
        raise ApiError(400, "validation_failed", "list_mapping values must be Planka list ids", {"field": "list_mapping"})
    if len(set(mapping.values())) != len(LIST_KEYS):
        raise ApiError(400, "validation_failed", "every column needs its own list", {"field": "list_mapping"})
    return {k: str(mapping[k]) for k in LIST_KEYS}


def validate_list_mapping(mapping: Any, board_lists: set[str]) -> dict[str, str]:
    """check_mapping_shape, and every list belongs to that board."""
    m = check_mapping_shape(mapping)
    if not set(m.values()) <= board_lists:
        raise ApiError(400, "validation_failed", "list_mapping refers to lists outside the board", {"field": "list_mapping"})
    return m


def board_unavailable(board_id: str) -> ApiError:
    """The one answer for every board the caller may not bind: missing, invisible to the service user, the caller not an
    editor of it, or the caller without a Planka identity. They cannot be told apart (RE5-6)."""
    return conflict("board_not_available", BOARD_UNAVAILABLE, board_id=board_id)


def require_board_editor(board: dict[str, Any], planka_user_id: str | None, board_id: str) -> None:
    """The caller (by the Planka identity bound to their account) is an editor member of the board, as the service user sees it."""
    if not planka_user_id:
        raise board_unavailable(board_id)
    members = ((board or {}).get("included") or {}).get("boardMemberships") or []
    if not any(isinstance(m, dict) and str(m.get("userId")) == str(planka_user_id) and m.get("role") == "editor" for m in members):
        raise board_unavailable(board_id)


def planka_identity(conn: Conn, user: dict[str, Any]) -> str | None:
    r = conn.execute("select planka_user_id from engine.users where id = %s", [user["id"]]).fetchone()
    return str(r["planka_user_id"]) if r and r.get("planka_user_id") else None


# ---------------------------------------------------------------- step 7
def spec_note(assessment: dict[str, Any] | None, note: str | None) -> str:
    """The planning request of step 7 (ADR-0022 entry B): draft the current state and next steps; carries the step-2
    suggestion (no CI -> the first task adds CI and basic tests) and the person's own note."""
    parts = ["請起草這個既有專案的現況與下一步（從既有 repo 匯入，ADR-0024）。"]
    if assessment and assessment.get("first_task_suggestion"):
        parts.append(f"評估結果：{FIRST_TASK}")
    if note and note.strip():
        parts.append(f"補充：{note.strip()}")
    return "\n".join(parts)


# ---------------------------------------------------------------- database
def can_start(conn: Conn, user: dict[str, Any]) -> bool:
    return users.has_role(conn, user, "project_creator") or users.has_role(conn, user, "repo_admin")


def _actor(user: dict[str, Any]) -> str:
    return f"user:{user['username']}"


SELECT_ONE = "select * from engine.project_imports where id = %s"
SELECT_LOCKED = "select * from engine.project_imports where id = %s for update"
_TARGET_ONE = f"{repos.TARGET_SQL} where t.id = %s"  # noqa: S608 - constant SQL


def access(conn: Conn, user: dict[str, Any], row: dict[str, Any]) -> str:
    """What the caller may see of this import now: "full" or "fleet" (fleet_view); anything else is 404."""
    if users.has_role(conn, user, "repo_admin"):
        return "full"
    if str(row["created_by"]) == str(user["id"]):
        if can_start(conn, user):
            return "full"
        if row.get("project_id") is not None and project_access.role_in(conn, user, row["project_id"]) is not None:
            return "full"
    if users.has_role(conn, user, "fleet_admin"):
        return "fleet"
    raise not_found("import")


def _visible_row(conn: Conn, user: dict[str, Any], import_id: Any, *, lock: bool) -> tuple[dict[str, Any], str]:
    row: dict[str, Any] | None = conn.execute(SELECT_LOCKED if lock else SELECT_ONE, [import_id]).fetchone()
    if row is None:
        raise not_found("import")
    return row, access(conn, user, row)


def _own_row(conn: Conn, user: dict[str, Any], import_id: Any) -> dict[str, Any]:
    """The import, locked, for a step only its starter may run (and only while they may still import: 403 for the starter,
    who knows the import exists; 404 for anyone who may not see it)."""
    row: dict[str, Any] | None = conn.execute(SELECT_LOCKED, [import_id]).fetchone()
    if row is None:
        raise not_found("import")
    if str(row["created_by"]) != str(user["id"]):
        access(conn, user, row)
        raise ApiError(403, "forbidden", "only the person who started this import can run its steps")
    if not can_start(conn, user):
        raise ApiError(403, "forbidden", "project_creator or repo_admin role required")
    return row


def own(conn: Conn, user: dict[str, Any], import_id: Any) -> dict[str, Any]:
    return _own_row(conn, user, import_id)


def _project(row: dict[str, Any]) -> Any:
    if row.get("project_id") is None:
        raise conflict("needs_board", NEEDS_BOARD)
    return row["project_id"]


def _record(conn: Conn, import_id: Any, key: str, value: dict[str, Any], *, project_id: Any = None) -> None:
    patch = Jsonb({key: {**value, "at": _now()}})
    if project_id is not None:
        conn.execute("update engine.project_imports set project_id = %s, steps = steps || %s, updated_at = now() where id = %s",
                     [project_id, patch, import_id])
    else:
        conn.execute("update engine.project_imports set steps = steps || %s, updated_at = now() where id = %s", [patch, import_id])


def targets_for(conn: Conn, user: dict[str, Any]) -> list[dict[str, Any]]:
    """Step 1 choices for a person who may import: every repo target, whether it can be chosen and why not (RE5-4)."""
    if not can_start(conn, user):
        raise ApiError(403, "forbidden", "project_creator or repo_admin role required")
    rows = conn.execute(f"{repos.TARGET_SQL} order by c.name, t.project_path, t.id").fetchall()  # noqa: S608 - constant SQL
    return [target_choice(r) for r in rows]


def start(conn: Conn, user: dict[str, Any], target_id: Any, cid: str) -> dict[str, Any]:
    """Step 1: only a repo target whose 測試連線 reached the project (target_selectable) can be imported."""
    if not can_start(conn, user):
        raise ApiError(403, "forbidden", "project_creator or repo_admin role required")
    tgt = conn.execute(_TARGET_ONE, [target_id]).fetchone()
    if tgt is None:
        raise not_found("repo target")
    ok, why = target_selectable(tgt)
    if not ok:
        raise conflict("target_not_checked", why or NOT_CHECKED, target_id=str(target_id))
    row = must(conn.execute("""insert into engine.project_imports (created_by, repo_target_id, steps)
                               values (%s, %s, %s) returning *""", [user["id"], tgt["id"], Jsonb({"repo": {"at": _now()}})]).fetchone())
    service.audit(conn, _actor(user), "import.start", f"import:{row['id']}", f"repo_target:{tgt['id']}", cid)
    return row


def visible(conn: Conn, user: dict[str, Any], import_id: Any) -> dict[str, Any]:
    return _visible_row(conn, user, import_id, lock=False)[0]


def begin_assessment(conn: Conn, user: dict[str, Any], import_id: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    """Step 2, first transaction: the target to read (its check must still let it be chosen) and a ticket {seq, target_version}
    that save_assessment checks, so a stale or overtaken result is never saved (RE5-8)."""
    row = _own_row(conn, user, import_id)
    tgt: dict[str, Any] | None = conn.execute(_TARGET_ONE, [row["repo_target_id"]]).fetchone()
    if tgt is None:
        raise not_found("repo target")
    ok, why = target_selectable(tgt)
    if not ok:
        raise conflict("target_not_checked", why or NOT_CHECKED, target_id=str(tgt["id"]))
    seq = int((row.get("steps") or {}).get("assess_seq") or 0) + 1
    conn.execute("update engine.project_imports set steps = jsonb_set(steps, '{assess_seq}', to_jsonb(%s::int)), updated_at = now() where id = %s",
                 [seq, row["id"]])
    return tgt, {"seq": seq, "target_version": tgt["version"]}


def save_assessment(conn: Conn, user: dict[str, Any], import_id: Any, result: dict[str, Any], ticket: dict[str, Any], cid: str) -> None:
    """Step 2, second transaction: saved only if no later assessment was started and the target (its connection and check)
    did not change meanwhile; otherwise 409 and the result is dropped. What is saved is public_assessment(result)."""
    row = _own_row(conn, user, import_id)
    if int((row.get("steps") or {}).get("assess_seq") or 0) != int(ticket["seq"]):
        raise conflict("assessment_superseded", "之後又開始了一次評估：這次的結果不保存")
    tgt = conn.execute(_TARGET_ONE + " for share of t", [row["repo_target_id"]]).fetchone()
    if tgt is None or tgt["version"] != ticket["target_version"] or not target_selectable(tgt)[0]:
        raise conflict("target_changed", "評估期間 repo target 的連線設定或測試連線結果變了：這次的結果不保存，請重新評估")
    clean = must(public_assessment(result))
    conn.execute("update engine.project_imports set assessment = %s, updated_at = now() where id = %s", [Jsonb(clean), row["id"]])
    failed = [i["name"] for i in clean["items"] if i["status"] in ("fail", "warn")]
    service.audit(conn, _actor(user), "import.assess", f"import:{row['id']}",
                  ("ok" if not failed else "ok; " + ",".join(failed)) if clean["complete"] else "incomplete", cid)


def _name(name: Any) -> str:
    n = name.strip() if isinstance(name, str) else ""
    if not 1 <= len(n) <= 100:
        raise ApiError(400, "validation_failed", "name must be 1-100 characters", {"field": "name"})
    return n


def _make_owner(conn: Conn, user: dict[str, Any], project_id: Any) -> None:
    conn.execute("""insert into engine.project_grants (user_id, project_id, role) values (%s, %s, 'owner')
                    on conflict (user_id, project_id) do update set role = 'owner'""", [user["id"], project_id])


def create_board(conn: Conn, cfg: Settings, user: dict[str, Any], import_id: Any, name: Any, cid: str) -> dict[str, Any]:
    """Step 3, new board: package E3's board_factory builds the six-column board and binds it (key import:<id>); the
    importer is its owner. Once the import has a project nothing is created again."""
    n = _name(name)
    row = _own_row(conn, user, import_id)
    if row.get("project_id") is not None:
        return row
    pid = board_factory.create_project(conn, cfg, name=n, key=board_key(row["id"]), owner_id=user["id"], operator_id=user["id"],
                                       actor=_actor(user), cid=cid)
    _make_owner(conn, user, pid)
    _record(conn, row["id"], "board", {"mode": "create"}, project_id=pid)
    service.audit(conn, _actor(user), "import.board", f"import:{row['id']}", f"create project:{pid}", cid)
    return {**row, "project_id": pid}


def bind_existing_board(conn: Conn, user: dict[str, Any], import_id: Any, board: dict[str, Any], board_id: str,
                        mapping: Any, cid: str) -> dict[str, Any]:
    """Step 3, existing board (`board` = Planka GET /api/boards/<id> as the service user, fetched before the transaction and
    already checked with require_board_editor): six columns mapped to its lists; a board that already is a project is refused.
    Binds of one board are serialized, and a bind that loses a race is 409, never 500 (RE5-10)."""
    row = _own_row(conn, user, import_id)
    lists = {str(x["id"]) for x in (board.get("included") or {}).get("lists") or []}
    m = validate_list_mapping(mapping, lists)
    conn.execute("select pg_advisory_xact_lock(hashtextextended(%s, 0))", [f"board:{board_id}"])
    if row.get("project_id") is not None:
        b = conn.execute("select board_id from engine.board_bindings where project_id = %s", [row["project_id"]]).fetchone()
        if b is not None and str(b["board_id"]) == board_id:
            return row
        raise conflict("import_has_board", "這個匯入已經有看板了")
    taken = conflict("board_already_bound", "這個看板已經是一個專案了")
    if conn.execute("select 1 from engine.board_bindings where board_id = %s", [board_id]).fetchone() is not None:
        raise taken
    item = board.get("item") or {}
    try:
        with conn.transaction():
            pid = must(conn.execute("insert into engine.projects (name, planka_project_id) values (%s, %s) returning id",
                                    [str(item.get("name") or board_id)[:200], item.get("projectId")]).fetchone())["id"]
            conn.execute("insert into engine.board_bindings (project_id, board_id, list_mapping) values (%s, %s, %s)", [pid, board_id, Jsonb(m)])
    except psycopg.errors.UniqueViolation:
        raise taken from None
    _make_owner(conn, user, pid)
    users.apply_default_grants(conn, pid)
    _record(conn, row["id"], "board", {"mode": "existing", "board_id": board_id}, project_id=pid)
    service.audit(conn, _actor(user), "board.bind", f"board:{board_id}", "ok", cid)
    service.audit(conn, _actor(user), "import.board", f"import:{row['id']}", f"existing board:{board_id} project:{pid}", cid)
    return {**row, "project_id": pid}


def bind_repository(conn: Conn, user: dict[str, Any], import_id: Any, cid: str) -> dict[str, Any]:
    """Step 4: exactly the project Repository page's binding (owner; the target's whole check must have passed)."""
    row = _own_row(conn, user, import_id)
    pid = _project(row)
    project_access.require(conn, user, pid, "owner")
    res = repos.bind(conn, pid, "gitlab", row["repo_target_id"], f"{_actor(user)} (role owner)", cid, require_check=True)
    service.audit(conn, _actor(user), "import.repository", f"import:{row['id']}", f"project:{pid} repo_target:{row['repo_target_id']}", cid)
    return res


def _grant_list(grants: Any, user: dict[str, Any]) -> list[tuple[str, str]]:
    if not isinstance(grants, list) or len(grants) > 50:
        raise ApiError(400, "validation_failed", "grants must be a list of at most 50 entries", {"field": "grants"})
    out: list[tuple[str, str]] = []
    for g in grants:
        if (not isinstance(g, dict) or set(g) != {"username", "role"} or not isinstance(g["username"], str)
                or not 1 <= len(g["username"]) <= 128 or g["role"] not in PROJECT_ROLES):
            raise ApiError(400, "validation_failed", "each grant is {username, role: owner|operator|viewer}", {"field": "grants"})
        if g["username"] == user["username"]:
            raise ApiError(400, "validation_failed", "you cannot change your own grant here", {"field": "grants", "username": g["username"]})
        if any(u == g["username"] for u, _ in out):
            raise ApiError(400, "validation_failed", "a person is listed twice", {"field": "grants", "username": g["username"]})
        out.append((g["username"], g["role"]))
    return out


def set_grants(conn: Conn, user: dict[str, Any], import_id: Any, grants: Any, cid: str) -> None:
    """Step 5: give the listed people their project role (adds or changes; never removes anyone)."""
    row = _own_row(conn, user, import_id)   # whose import this is comes before what the body says
    wanted = _grant_list(grants, user)
    pid = _project(row)
    project_access.require(conn, user, pid, "owner")
    for username, role in wanted:
        u = conn.execute("select id, disabled from engine.users where username = %s", [username]).fetchone()
        if u is None or u["disabled"]:
            raise ApiError(400, "validation_failed", "unknown or disabled user", {"field": "grants", "username": username})
        before = conn.execute("select role from engine.project_grants where user_id = %s and project_id = %s for update",
                              [u["id"], pid]).fetchone()
        if before is not None and before["role"] == role:
            continue
        conn.execute("""insert into engine.project_grants (user_id, project_id, role) values (%s, %s, %s)
                        on conflict (user_id, project_id) do update set role = excluded.role""", [u["id"], pid, role])
        service.audit(conn, _actor(user), "project.grant", f"project:{pid}",
                      f"{username}: {before['role'] if before else '-'} -> {role}", cid)
    _record(conn, row["id"], "grants", {"count": len(wanted)})
    service.audit(conn, _actor(user), "import.grants", f"import:{row['id']}", f"{len(wanted)} grants", cid)


def set_agents(conn: Conn, user: dict[str, Any], import_id: Any, agent_ids: Any, cid: str) -> None:
    """Step 6 (fleet_admin): allow these agents to work on the project (adds; never removes)."""
    if not isinstance(agent_ids, list) or len(agent_ids) > 50 or not all(isinstance(a, str) for a in agent_ids):
        raise ApiError(400, "validation_failed", "agent_ids must be a list of at most 50 ids", {"field": "agent_ids"})
    try:
        ids = sorted({str(uuid.UUID(a)) for a in agent_ids})
    except ValueError:
        raise ApiError(400, "validation_failed", "agent_ids must be UUIDs", {"field": "agent_ids"}) from None
    row, _ = _visible_row(conn, user, import_id, lock=True)
    if not users.has_role(conn, user, "fleet_admin"):
        raise ApiError(403, "forbidden", "請管理員完成：指定 agent 需要 fleet_admin", {"step": "agents", "code": "needs_fleet_admin"})
    pid = _project(row)
    known = {str(r["id"]) for r in conn.execute("select id from engine.agents where id = any(%s::uuid[])", [ids]).fetchall()}
    if known != set(ids):
        raise ApiError(400, "validation_failed", "unknown agent", {"field": "agent_ids", "unknown": sorted(set(ids) - known)})
    for aid in ids:
        added = conn.execute("insert into engine.agent_projects (agent_id, project_id) values (%s, %s) on conflict do nothing",
                             [aid, pid]).rowcount
        if added:
            service.audit(conn, f"{_actor(user)} (role fleet_admin)", "agent.project_add", f"agent:{aid}", f"project:{pid}", cid)
    _record(conn, row["id"], "agents", {"count": len(ids)})
    service.audit(conn, f"{_actor(user)} (role fleet_admin)", "import.agents", f"import:{row['id']}", f"{len(ids)} agents", cid)


PROPOSAL_SQL = """select p.status, p.reason, p.revision_id,
                         exists (select 1 from engine.attempts a where a.proposal_id = p.id
                                 and a.state in ('queued', 'leased', 'running', 'recovery_pending')) as active
                  from engine.project_proposals p where p.id = %s"""


def _proposal(conn: Conn, request_id: Any) -> dict[str, Any] | None:
    try:
        rid = str(uuid.UUID(str(request_id)))
    except ValueError:
        return None
    row: dict[str, Any] | None = conn.execute(PROPOSAL_SQL, [rid]).fetchone()
    return row


def first_spec(conn: Conn, user: dict[str, Any], import_id: Any, mode: Any, note: Any, cid: str) -> None:
    """Step 7: 「請 AI 起草現況與下一步」 asks a planning agent (ADR-0022 entry B) and is done only when its draft exists;
    while it drafts, asking again returns the same request. After it failed it can be asked again or replaced by 「我自己寫」,
    which is simply done."""
    if mode not in ("ai", "self"):
        raise ApiError(400, "validation_failed", "mode must be ai or self", {"field": "mode"})
    if note is not None and (not isinstance(note, str) or len(note) > 2000):
        raise ApiError(400, "validation_failed", "note must be at most 2000 characters", {"field": "note"})
    row = _own_row(conn, user, import_id)
    pid = _project(row)
    project_access.require(conn, user, pid, "owner")
    prev = (row.get("steps") or {}).get("spec") or {}
    if prev.get("mode") == "self" and mode == "self":
        return
    if prev.get("mode") == "ai":
        state = spec_state(_proposal(conn, prev.get("request_id")))
        if state != "failed":
            if mode == "ai" or state == "drafted":
                return
            raise conflict("spec_draft_in_progress", "AI 正在起草第一份規格：等它完成或失敗後才能改選「我自己寫」")
    if mode == "ai":
        rid = planning.request_spec_draft(conn, project_id=pid, user=user, note=spec_note(row.get("assessment"), note), cid=cid)
        _record(conn, row["id"], "spec", {"mode": "ai", "request_id": str(rid)})
    else:
        _record(conn, row["id"], "spec", {"mode": "self"})
    service.audit(conn, _actor(user), "import.spec", f"import:{row['id']}", mode, cid)


# ---------------------------------------------------------------- views
def _facts(conn: Conn, user: dict[str, Any], row: dict[str, Any], tgt: dict[str, Any] | None, *, full: bool) -> dict[str, Any]:
    f: dict[str, Any] = {"fleet_admin": users.has_role(conn, user, "fleet_admin"), "agents": [], "target_check": check_summary(tgt)}
    pid = row.get("project_id")
    if pid is None:
        return f
    agents = conn.execute("""select a.id, a.unix_user, a.capabilities, a.state from engine.agents a
                             join engine.agent_projects ap on ap.agent_id = a.id where ap.project_id = %s order by a.unix_user, a.id""",
                          [pid]).fetchall()
    f["agents"] = [{"id": str(a["id"]), "unix_user": a["unix_user"], "capabilities": list(a["capabilities"]), "state": a["state"]}
                   for a in agents]
    f["plan_agent_available"] = any("plan" in a["capabilities"] and can_take_work(a) for a in f["agents"])
    if not full:
        return f
    p = conn.execute("select repo_binding, repo_target_id from engine.projects where id = %s", [pid]).fetchone() or {}
    b = conn.execute("select board_id from engine.board_bindings where project_id = %s", [pid]).fetchone()
    locked = conn.execute("select 1 from engine.attempts x join engine.tasks t on t.id = x.task_id where t.project_id = %s limit 1",
                          [pid]).fetchone() is not None
    grants = conn.execute("""select u.username, g.role from engine.project_grants g join engine.users u on u.id = g.user_id
                             where g.project_id = %s order by u.username""", [pid]).fetchall()
    spec = (row.get("steps") or {}).get("spec") or {}
    f.update({"repo_binding": p.get("repo_binding"), "repo_target_id": p.get("repo_target_id"), "locked": locked,
              "board_id": str(b["board_id"]) if b else None,
              "grants": [{"username": g["username"], "role": g["role"]} for g in grants],
              "spec_request": _proposal(conn, spec.get("request_id")) if spec.get("mode") == "ai" else None})
    return f


def view(conn: Conn, user: dict[str, Any], row: dict[str, Any]) -> dict[str, Any]:
    level = access(conn, user, row)
    tgt = conn.execute(_TARGET_ONE, [row["repo_target_id"]]).fetchone()
    st = steps(row, _facts(conn, user, row, tgt, full=level == "full"))
    if level == "fleet":
        p = conn.execute("select name from engine.projects where id = %s", [row["project_id"]]).fetchone() if row.get("project_id") else None
        return fleet_view(row, st, p["name"] if p else None)
    who = conn.execute("select username from engine.users where id = %s", [row["created_by"]]).fetchone()
    todo = [s["step"] for s in st if s["status"] != "done"]
    mine = str(row["created_by"]) == str(user["id"])
    return {"id": str(row["id"]), "view": "full", "created_by": who["username"] if who else None, "created_at": service.iso(row["created_at"]),
            "updated_at": service.iso(row["updated_at"]), "project_id": str(row["project_id"]) if row.get("project_id") else None,
            "repo_target": ({"id": str(tgt["id"]), "connection_name": tgt["connection_name"], "project_path": tgt["project_path"],
                             "gitlab_project_id": tgt["gitlab_project_id"], "check_ok": repos.check_ok(tgt),
                             "selectable": target_selectable(tgt)[0]} if tgt else None),
            "assessment": public_assessment(row.get("assessment")), "steps": st, "complete": not todo, "next_step": todo[0] if todo else None,
            "can_edit": mine and can_start(conn, user)}


def encode_cursor(row: dict[str, Any]) -> str:
    at = row["created_at"]
    raw = json.dumps([at.isoformat() if isinstance(at, datetime) else str(at), str(row["id"])]).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def decode_cursor(cursor: str) -> tuple[datetime, str]:
    bad = ApiError(400, "validation_failed", "cursor is not one this list returned", {"field": "cursor"})
    if not isinstance(cursor, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", cursor):
        raise bad
    try:
        at, iid = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))
        when = datetime.fromisoformat(at)
        if when.tzinfo is None:
            raise ValueError("naive")
        return when, str(uuid.UUID(iid))
    except (ValueError, TypeError, binascii.Error):
        raise bad from None


def list_for(conn: Conn, user: dict[str, Any], cursor: str | None = None, limit: int = LIST_PAGE) -> dict[str, Any]:
    """Imports the caller may see now, newest first, `limit` per page with a cursor for the next one: repo_admin every import;
    others their own while they may still import or hold a grant on its project (RE5-3, RE5-11)."""
    where, params = ["true"], []
    if not users.has_role(conn, user, "repo_admin"):
        where.append("""i.created_by = %s and (%s or (i.project_id is not null and exists
                        (select 1 from engine.project_grants g where g.project_id = i.project_id and g.user_id = %s)))""")
        params += [user["id"], can_start(conn, user), user["id"]]
    if cursor:
        at, iid = decode_cursor(cursor)
        where.append("(i.created_at, i.id) < (%s, %s::uuid)")
        params += [at, iid]
    sql = f"select i.* from engine.project_imports i where {' and '.join(where)} order by i.created_at desc, i.id desc limit %s"  # noqa: S608
    rows = conn.execute(sql, [*params, limit + 1]).fetchall()
    page = rows[:limit]
    return {"items": [view(conn, user, r) for r in page], "next_cursor": encode_cursor(page[-1]) if len(rows) > limit else None}
