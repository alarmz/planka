"""Import an existing project (ADR-0024, F5): a seven-step wizard whose state lives in engine.project_imports.

Every step can be run again and never creates anything twice; the state of a step is read from what exists (the project,
its board binding, its repository binding, its agents) wherever it can be, and only the person's own decisions (grants,
agents, first spec) are recorded in `steps`. A failed assessment item never blocks the next step: it carries its consequence.

Who may do what (each step checked on its own):
- start and run steps 1-5 and 7: the person who started the import, while they still hold project_creator or repo_admin;
  steps 4, 5 and 7 also need owner on the project (the same rule as the project's own Repository and member pages);
- step 6 (agents): fleet_admin. Everyone else sees "請管理員完成" and can go on with the other steps;
- see an import: its starter, repo_admin (sees every import) and fleet_admin (to finish step 6).
The wizard never creates GitLab projects, pushes code or changes branches, MRs or tags (ADR-0024 §2.2): step 2 only reads.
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
from psycopg.types.json import Jsonb

from cc_engine.adapters import git_gitlab
from cc_engine.config import Settings
from cc_engine.db.conn import Conn, must
from cc_engine.domain import access, board_factory, planning, repo_check, repos, service, users
from cc_engine.domain.errors import ApiError, conflict, not_found

STEP_KEYS = ("repo", "assess", "board", "repository", "grants", "agents", "spec")
ASSESS_ITEMS = ("has_main", "main_protected", "has_ci", "has_test_command", "repo_size", "open_mrs")
REQUIRED_CAPS = ("dev", "review", "validation")
LIST_KEYS = ("backlog", "ready", "running", "waiting", "review", "done")
PROJECT_ROLES = ("owner", "operator", "viewer")
LARGE_REPO = 1024 ** 3
FILE_LIMIT = 200_000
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
_TEST_CMD = re.compile(
    r"(?<![\w./-])("
    r"(?:python3? -m )?pytest\b|python3? -m unittest\b|(?:npm|pnpm|yarn)(?: run)? test\b|go test\b|cargo test\b|"
    r"\./mvnw\b[^\n]*\b(?:test|verify)\b|mvn\b[^\n]*\b(?:test|verify)\b|(?:\./)?gradlew?\b[^\n]*\btest\b|make test\b|"
    r"dotnet test\b|tox\b|ctest\b|phpunit\b|(?:bundle exec )?rspec\b"
    r")[^\n#'\"]*")


def board_key(import_id: Any) -> str:
    """The board_factory key of an import: re-running step 3 returns the same project."""
    return f"import:{import_id}"


def _now() -> str:
    return datetime.now(UTC).isoformat()


# ---------------------------------------------------------------- step 2: read-only assessment
def find_test_command(ci: str | None, package_json: str | None, makefile: str | None) -> str | None:
    """A test command the repo already has: one run by its CI, else `npm test` / `make test` when those are defined."""
    for line in (ci or "").splitlines():
        m = _TEST_CMD.search(line)
        if m:
            return m.group(0).strip()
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


def assess(cfg: git_gitlab.GitLabConfig, transport: httpx.BaseTransport | None = None) -> dict[str, Any]:
    """Step 2 (network; call with no transaction open): GET requests only. Each item pass / fail / warn / unknown with its
    detail and, when not passed, its consequence. Only an unreachable GitLab makes the result incomplete."""
    cl = git_gitlab.GitLabClient(cfg, transport=transport, timeout=10.0)
    pid = cfg.project_id
    try:
        proj = cl.request("GET", f"/projects/{pid}", params={"statistics": "true"}, allow_404=True)
        if not isinstance(proj, dict):
            return _incomplete(f"找不到 GitLab project {pid}（或 broker 看不到）")
        has_main = cl.request("GET", f"/projects/{pid}/repository/branches/main", allow_404=True) is not None
        out = [_item("has_main", "pass" if has_main else "fail", "有 main 分支" if has_main else "沒有 main 分支")]
        if not has_main:
            out += [_item("main_protected", "fail", "沒有 main 分支"), _item("has_ci", "fail", "沒有 main 分支"),
                    _item("has_test_command", "fail", "沒有 main 分支")]
            ci = None
        else:
            pb = cl.request("GET", f"/projects/{pid}/protected_branches/main", allow_404=True)
            if pb is None:
                out.append(_item("main_protected", "fail", "main 沒有受保護"))
            elif pb.get("allow_force_push"):
                out.append(_item("main_protected", "fail", "main 允許 force push"))
            elif any(int(a.get("access_level") or 0) < repo_check.MAINTAINER for a in pb.get("push_access_levels") or []):
                out.append(_item("main_protected", "fail", "Maintainer 以下的人也能推 main"))
            else:
                out.append(_item("main_protected", "pass", "main 受保護，禁止 force push"))
            ci = _file(cl, pid, ".gitlab-ci.yml")
            out.append(_item("has_ci", "pass" if ci is not None else "fail", "main 有 .gitlab-ci.yml" if ci is not None else "main 沒有 .gitlab-ci.yml"))
            cmd = find_test_command(ci, _file(cl, pid, "package.json"), _file(cl, pid, "Makefile"))
            out.append(_item("has_test_command", "pass" if cmd else "fail", f"測試指令：{cmd}" if cmd else "CI、package.json、Makefile 都沒有測試指令", cmd))
        size = (proj.get("statistics") or {}).get("repository_size")
        if isinstance(size, int) and not isinstance(size, bool):
            out.append(_item("repo_size", "warn" if size > LARGE_REPO else "pass", f"repo 大小 {size / 1024 / 1024:.1f} MiB", size))
        else:
            out.append(_item("repo_size", "unknown", "GitLab 沒有回報 repo 大小", None))
        mrs = cl.request("GET", f"/projects/{pid}/merge_requests", params={"state": "opened", "per_page": 100}) or []
        n = len(mrs) if isinstance(mrs, list) else 0
        detail = "沒有未合併的 MR" if n == 0 else (f"{n} 個以上未合併的 MR" if n >= 100 else f"{n} 個未合併的 MR")
        out.append(_item("open_mrs", "warn" if n else "pass", detail, n))
    except git_gitlab.TLSRefused:
        return _incomplete("GitLab 憑證無法用設定的 CA 驗證")
    except git_gitlab.Unavailable:
        return _incomplete("連不到 GitLab，請稍後重跑評估")
    except git_gitlab.GitLabError as e:
        return _incomplete(f"GitLab 回應錯誤（HTTP {e.status}）" if e.status else "GitLab 回應錯誤")
    by = {i["name"]: i for i in out}
    weak = by["has_ci"]["status"] != "pass" or by["has_test_command"]["status"] != "pass"
    return {"complete": True, "checked_at": _now(), "error": None, "items": [by[n] for n in ASSESS_ITEMS],
            "first_task_suggestion": FIRST_TASK if weak else None}


def assess_target(target: dict[str, Any]) -> dict[str, Any]:
    """Step 2 for a repo target row (repos.TARGET_SQL): its connection secrets and allow-list, then assess()."""
    try:
        cfg = repos.config_for_row(target)
    except (ValueError, repos.SecretUnavailable):
        return _incomplete("repo 連線設定無效或 secret 檔案不可用：請 repo_admin 到 Repo 設定執行測試連線")
    return assess(cfg)


# ---------------------------------------------------------------- step states
def missing_capabilities(cap_lists: Iterable[Iterable[str]]) -> list[str]:
    have = {c for caps in cap_lists for c in caps}
    return [c for c in REQUIRED_CAPS if c not in have]


def _step(n: int, status: str, reason: str | None = None, code: str | None = None, **extra: Any) -> dict[str, Any]:
    return {"step": n, "key": STEP_KEYS[n - 1], "status": status, "reason": reason if status != "done" else None, "code": code, **extra}


def steps(row: dict[str, Any], facts: dict[str, Any]) -> list[dict[str, Any]]:
    """Done / todo / blocked (with the reason) for each of the seven steps, from the import row and what exists now:
    facts = {repo_binding, repo_target_id, locked, agents: [{capabilities...}], fleet_admin, [grants], [board_id]}."""
    rec = row.get("steps") or {}
    has_project = row.get("project_id") is not None
    a = row.get("assessment")
    out = [_step(1, "done")]
    if a is None:
        out.append(_step(2, "todo", "尚未評估"))
    elif not a.get("complete"):
        out.append(_step(2, "todo", f"上次評估沒有完成：{a.get('error') or '原因不明'}；請重跑"))
    else:
        out.append(_step(2, "done", first_task_suggestion=a.get("first_task_suggestion")))
    out.append(_step(3, "done", project_id=str(row["project_id"]), board_id=facts.get("board_id"))
               if has_project else _step(3, "todo", "尚未建立或選擇看板"))
    if not has_project:
        out.append(_step(4, "blocked", NEEDS_BOARD, "needs_board"))
    elif facts.get("repo_binding") == "gitlab" and str(facts.get("repo_target_id")) == str(row["repo_target_id"]):
        out.append(_step(4, "done"))
    elif facts.get("locked") and facts.get("repo_binding") is not None:
        out.append(_step(4, "blocked", "專案已經有工作，repo 綁定不能再改", "binding_locked"))
    else:
        out.append(_step(4, "todo", "尚未綁定這個 repo"))
    grants = {"grants": facts["grants"]} if "grants" in facts else {}
    if not has_project:
        out.append(_step(5, "blocked", NEEDS_BOARD, "needs_board", **grants))
    else:
        out.append(_step(5, "done" if "grants" in rec else "todo", "尚未指定 owner／operator／viewer", **grants))
    agents = facts.get("agents") or []
    missing = missing_capabilities(x.get("capabilities") or [] for x in agents)
    hint = f"這個專案還沒有具備 {'、'.join(missing)} 能力的 agent：任務會停在那個階段" if missing else None
    extra: dict[str, Any] = {"agents": [x for x in agents if "id" in x], "missing_capabilities": missing, "hint": hint}
    if not has_project:
        out.append(_step(6, "blocked", NEEDS_BOARD, "needs_board", **extra))
    elif "agents" in rec:
        out.append(_step(6, "done", **extra))
    elif not facts.get("fleet_admin"):
        out.append(_step(6, "blocked", NEEDS_ADMIN, "needs_fleet_admin", **extra))
    else:
        out.append(_step(6, "todo", "尚未指定可接這個專案的 agent", **extra))
    spec = rec.get("spec") or {}
    spec_extra = {"mode": spec.get("mode"), "request_id": spec.get("request_id")}
    if not has_project:
        out.append(_step(7, "blocked", NEEDS_BOARD, "needs_board", **spec_extra))
    else:
        out.append(_step(7, "done" if spec else "todo", "尚未選擇第一份規格的寫法", **spec_extra))
    return out


# ---------------------------------------------------------------- step 3: an existing board
def validate_list_mapping(mapping: Any, board_lists: set[str]) -> dict[str, str]:
    """An existing board maps all six columns (ADR-0020: 等待處理 included) to six different lists of that board."""
    if not isinstance(mapping, dict) or set(mapping) != set(LIST_KEYS):
        raise ApiError(400, "validation_failed", f"list_mapping must map exactly {', '.join(LIST_KEYS)}", {"field": "list_mapping"})
    if not all(isinstance(v, str) and re.fullmatch(r"\d{1,30}", v) for v in mapping.values()):
        raise ApiError(400, "validation_failed", "list_mapping values must be Planka list ids", {"field": "list_mapping"})
    if len(set(mapping.values())) != len(LIST_KEYS):
        raise ApiError(400, "validation_failed", "every column needs its own list", {"field": "list_mapping"})
    if not set(mapping.values()) <= board_lists:
        raise ApiError(400, "validation_failed", "list_mapping refers to lists outside the board", {"field": "list_mapping"})
    return {k: str(mapping[k]) for k in LIST_KEYS}


# ---------------------------------------------------------------- step 7
def spec_note(assessment: dict[str, Any] | None, note: str | None) -> str:
    """The planning request of step 7 (ADR-0022 entry B): draft the current state and next steps; carries the step-2
    suggestion (no CI -> the first task adds CI and basic tests) and the person's own note."""
    parts = ["請起草這個既有專案的現況與下一步（從既有 repo 匯入，ADR-0024）。"]
    if assessment and assessment.get("first_task_suggestion"):
        parts.append(f"評估結果：{assessment['first_task_suggestion']}")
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


def _visible_row(conn: Conn, user: dict[str, Any], import_id: Any, *, lock: bool) -> dict[str, Any]:
    sql = SELECT_LOCKED if lock else SELECT_ONE
    row: dict[str, Any] | None = conn.execute(sql, [import_id]).fetchone()
    if row is None:
        raise not_found("import")
    if str(row["created_by"]) == str(user["id"]):
        return row
    if users.has_role(conn, user, "repo_admin") or users.has_role(conn, user, "fleet_admin"):
        return row
    raise not_found("import")


def _own_row(conn: Conn, user: dict[str, Any], import_id: Any) -> dict[str, Any]:
    """The import, locked, for a step only its starter may run (and only while they may still import)."""
    row = _visible_row(conn, user, import_id, lock=True)
    if str(row["created_by"]) != str(user["id"]):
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


def start(conn: Conn, user: dict[str, Any], target_id: Any, cid: str) -> dict[str, Any]:
    """Step 1: only a repo target whose connection check passed (ADR-0019) can be imported."""
    if not can_start(conn, user):
        raise ApiError(403, "forbidden", "project_creator or repo_admin role required")
    tgt = conn.execute(f"{repos.TARGET_SQL} where t.id = %s", [target_id]).fetchone()  # noqa: S608 - constant SQL
    if tgt is None:
        raise not_found("repo target")
    if not repos.check_ok(tgt):
        raise conflict("target_not_checked", "這個 repo target 的測試連線還沒通過，不能匯入：請 repo_admin 先到 Repo 設定執行測試連線",
                       target_id=str(target_id))
    row = must(conn.execute("""insert into engine.project_imports (created_by, repo_target_id, steps)
                               values (%s, %s, %s) returning *""", [user["id"], tgt["id"], Jsonb({"repo": {"at": _now()}})]).fetchone())
    service.audit(conn, _actor(user), "import.start", f"import:{row['id']}", f"repo_target:{tgt['id']}", cid)
    return row


def visible(conn: Conn, user: dict[str, Any], import_id: Any) -> dict[str, Any]:
    return _visible_row(conn, user, import_id, lock=False)


def target_of(conn: Conn, user: dict[str, Any], import_id: Any) -> dict[str, Any]:
    """The repo target row of an import the caller may assess (step 2 runs its network part outside the transaction)."""
    row = _own_row(conn, user, import_id)
    tgt: dict[str, Any] | None = conn.execute(f"{repos.TARGET_SQL} where t.id = %s", [row["repo_target_id"]]).fetchone()  # noqa: S608
    if tgt is None:
        raise not_found("repo target")
    return tgt


def save_assessment(conn: Conn, user: dict[str, Any], import_id: Any, result: dict[str, Any], cid: str) -> None:
    row = _own_row(conn, user, import_id)
    conn.execute("update engine.project_imports set assessment = %s, updated_at = now() where id = %s", [Jsonb(result), row["id"]])
    failed = [i["name"] for i in result["items"] if i["status"] in ("fail", "warn")]
    service.audit(conn, _actor(user), "import.assess", f"import:{row['id']}",
                  ("ok" if not failed else "ok; " + ",".join(failed)) if result["complete"] else "incomplete", cid)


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
    """Step 3, existing board (`board` = Planka GET /api/boards/<id> as the service user, fetched before the transaction):
    six columns mapped to its lists; a board that already is a project is refused."""
    row = _own_row(conn, user, import_id)
    lists = {str(x["id"]) for x in (board.get("included") or {}).get("lists") or []}
    m = validate_list_mapping(mapping, lists)
    if row.get("project_id") is not None:
        b = conn.execute("select board_id from engine.board_bindings where project_id = %s", [row["project_id"]]).fetchone()
        if b is not None and str(b["board_id"]) == board_id:
            return row
        raise conflict("import_has_board", "這個匯入已經有看板了")
    if conn.execute("select 1 from engine.board_bindings where board_id = %s", [board_id]).fetchone() is not None:
        raise conflict("board_already_bound", "這個看板已經是一個專案了")
    item = board.get("item") or {}
    pid = must(conn.execute("insert into engine.projects (name, planka_project_id) values (%s, %s) returning id",
                            [str(item.get("name") or board_id)[:200], item.get("projectId")]).fetchone())["id"]
    conn.execute("insert into engine.board_bindings (project_id, board_id, list_mapping) values (%s, %s, %s)", [pid, board_id, Jsonb(m)])
    _make_owner(conn, user, pid)
    users.apply_default_grants(conn, pid)
    _record(conn, row["id"], "board", {"mode": "existing", "board_id": board_id}, project_id=pid)
    service.audit(conn, _actor(user), "board.bind", f"board:{board_id}", "ok", cid)
    service.audit(conn, _actor(user), "import.board", f"import:{row['id']}", f"existing board:{board_id} project:{pid}", cid)
    return {**row, "project_id": pid}


def bind_repository(conn: Conn, user: dict[str, Any], import_id: Any, cid: str) -> dict[str, Any]:
    """Step 4: exactly the project Repository page's binding (owner; the target's check must have passed)."""
    row = _own_row(conn, user, import_id)
    pid = _project(row)
    access.require(conn, user, pid, "owner")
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
    wanted = _grant_list(grants, user)
    row = _own_row(conn, user, import_id)
    pid = _project(row)
    access.require(conn, user, pid, "owner")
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
    row = _visible_row(conn, user, import_id, lock=True)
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


def first_spec(conn: Conn, user: dict[str, Any], import_id: Any, mode: Any, note: Any, cid: str) -> None:
    """Step 7: 「請 AI 起草現況與下一步」 asks a planning agent once (ADR-0022 entry B); 「我自己寫」 is simply done."""
    if mode not in ("ai", "self"):
        raise ApiError(400, "validation_failed", "mode must be ai or self", {"field": "mode"})
    if note is not None and (not isinstance(note, str) or len(note) > 2000):
        raise ApiError(400, "validation_failed", "note must be at most 2000 characters", {"field": "note"})
    row = _own_row(conn, user, import_id)
    pid = _project(row)
    access.require(conn, user, pid, "owner")
    prev = (row.get("steps") or {}).get("spec") or {}
    if prev.get("mode") == "ai" or prev.get("mode") == mode:
        return
    if mode == "ai":
        rid = planning.request_spec_draft(conn, project_id=pid, user=user, note=spec_note(row.get("assessment"), note), cid=cid)
        _record(conn, row["id"], "spec", {"mode": "ai", "request_id": str(rid)})
    else:
        _record(conn, row["id"], "spec", {"mode": "self"})
    service.audit(conn, _actor(user), "import.spec", f"import:{row['id']}", mode, cid)


# ---------------------------------------------------------------- views
def _facts(conn: Conn, user: dict[str, Any], row: dict[str, Any]) -> dict[str, Any]:
    f: dict[str, Any] = {"fleet_admin": users.has_role(conn, user, "fleet_admin"), "agents": []}
    pid = row.get("project_id")
    if pid is None:
        return f
    p = conn.execute("select repo_binding, repo_target_id from engine.projects where id = %s", [pid]).fetchone() or {}
    b = conn.execute("select board_id from engine.board_bindings where project_id = %s", [pid]).fetchone()
    locked = conn.execute("select 1 from engine.attempts x join engine.tasks t on t.id = x.task_id where t.project_id = %s limit 1",
                          [pid]).fetchone() is not None
    agents = conn.execute("""select a.id, a.unix_user, a.capabilities from engine.agents a
                             join engine.agent_projects ap on ap.agent_id = a.id where ap.project_id = %s order by a.unix_user, a.id""",
                          [pid]).fetchall()
    grants = conn.execute("""select u.username, g.role from engine.project_grants g join engine.users u on u.id = g.user_id
                             where g.project_id = %s order by u.username""", [pid]).fetchall()
    f.update({"repo_binding": p.get("repo_binding"), "repo_target_id": p.get("repo_target_id"), "locked": locked,
              "board_id": str(b["board_id"]) if b else None,
              "agents": [{"id": str(a["id"]), "unix_user": a["unix_user"], "capabilities": list(a["capabilities"])} for a in agents],
              "grants": [{"username": g["username"], "role": g["role"]} for g in grants]})
    return f


def view(conn: Conn, user: dict[str, Any], row: dict[str, Any]) -> dict[str, Any]:
    tgt = conn.execute(f"{repos.TARGET_SQL} where t.id = %s", [row["repo_target_id"]]).fetchone()  # noqa: S608 - constant SQL
    who = conn.execute("select username from engine.users where id = %s", [row["created_by"]]).fetchone()
    st = steps(row, _facts(conn, user, row))
    todo = [s["step"] for s in st if s["status"] != "done"]
    mine = str(row["created_by"]) == str(user["id"])
    return {"id": str(row["id"]), "created_by": who["username"] if who else None, "created_at": service.iso(row["created_at"]),
            "updated_at": service.iso(row["updated_at"]), "project_id": str(row["project_id"]) if row.get("project_id") else None,
            "repo_target": ({"id": str(tgt["id"]), "connection_name": tgt["connection_name"], "project_path": tgt["project_path"],
                             "gitlab_project_id": tgt["gitlab_project_id"], "check_ok": repos.check_ok(tgt)} if tgt else None),
            "assessment": row.get("assessment"), "steps": st, "complete": not todo, "next_step": todo[0] if todo else None,
            "can_edit": mine and can_start(conn, user)}


def list_for(conn: Conn, user: dict[str, Any]) -> list[dict[str, Any]]:
    """The caller's own imports, newest first; repo_admin sees every import."""
    if users.has_role(conn, user, "repo_admin"):
        rows = conn.execute("select * from engine.project_imports order by created_at desc, id limit 200").fetchall()
    else:
        rows = conn.execute("select * from engine.project_imports where created_by = %s order by created_at desc, id limit 200",
                            [user["id"]]).fetchall()
    return [view(conn, user, r) for r in rows]
