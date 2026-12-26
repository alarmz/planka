"""ADR-0024 import wizard (F5), pure parts: the step-2 assessment, step states, list mapping, step 3 / step 7 hand-off to
package E3 (board_factory / planning are replaced by fakes here), and the sandbox-only guard of scripts/import-repo.sh."""
from __future__ import annotations

import base64
import json
import os
import ssl
import subprocess
import uuid
from pathlib import Path
from typing import Any

import httpx
import pytest
from cc_engine.adapters import git_gitlab
from cc_engine.domain import board_factory, imports, planning
from cc_engine.domain.errors import ApiError

ROOT = Path(__file__).resolve().parents[3]
TOKEN = "glpat-SECRET-import-0123456789"  # noqa: S105 - synthetic


# ---------------------------------------------------------------- step 2: assessment (I7-R3)
def b64(s: str) -> str:
    return base64.b64encode(s.encode()).decode()


CI_WITH_TESTS = "stages: [test]\nunit:\n  stage: test\n  script:\n    - pytest -q\n"


def gitlab(**over: Any) -> dict[str, Any]:
    state: dict[str, Any] = {
        "project": {"id": 42, "path_with_namespace": "team/app", "statistics": {"repository_size": 5 * 1024 * 1024}},
        "branch": {"name": "main", "commit": {"id": "a" * 40}},
        "protected": {"name": "main", "allow_force_push": False, "push_access_levels": [{"access_level": 40}]},
        "ci": {"file_name": ".gitlab-ci.yml", "encoding": "base64", "content": b64(CI_WITH_TESTS)},
        "package": None,
        "makefile": None,
        "mrs": [],
    }
    state.update(over)
    return state


def transport(state: dict[str, Any], seen: list[httpx.Request] | None = None) -> httpx.MockTransport:
    def handle(req: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(req)
        if state.get("down"):
            raise httpx.ConnectError("connection refused", request=req)
        if state.get("tls"):
            raise httpx.ConnectError("[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed", request=req)
        if req.headers.get("PRIVATE-TOKEN") != TOKEN:
            return httpx.Response(401, json={"message": "401 Unauthorized"})
        p = req.url.raw_path.decode().split("?")[0]
        table = {"/api/v4/projects/42": "project", "/api/v4/projects/42/repository/branches/main": "branch",
                 "/api/v4/projects/42/protected_branches/main": "protected",
                 "/api/v4/projects/42/repository/files/.gitlab-ci.yml": "ci",
                 "/api/v4/projects/42/repository/files/package.json": "package",
                 "/api/v4/projects/42/repository/files/Makefile": "makefile",
                 "/api/v4/projects/42/merge_requests": "mrs"}
        key = table.get(p)
        if key is None or state.get(key) is None:
            return httpx.Response(404, json={"message": "404 Not Found"})
        return httpx.Response(200, content=json.dumps(state[key]).encode(), headers={"content-type": "application/json"})
    return httpx.MockTransport(handle)


@pytest.fixture()
def cfg(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> git_gitlab.GitLabConfig:
    ca = tmp_path / "ca.crt"
    ca.write_text("x")
    monkeypatch.setattr(git_gitlab.GitLabConfig, "ssl_context", lambda self: ssl.create_default_context())
    return git_gitlab.GitLabConfig(url="https://127.0.0.1:47343", project_id=42, project_path="team/app", token=TOKEN, ca_file=str(ca))


def run(cfg: git_gitlab.GitLabConfig, state: dict[str, Any], seen: list[httpx.Request] | None = None) -> dict[str, Any]:
    res = imports.assess(cfg, transport(state, seen))
    assert TOKEN not in json.dumps(res)
    return res


def items(res: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {i["name"]: i for i in res["items"]}


def test_assessment_reports_every_item_in_order(cfg):  # I7-R3
    res = run(cfg, gitlab())
    assert [i["name"] for i in res["items"]] == ["has_main", "main_protected", "has_ci", "has_test_command", "repo_size", "open_mrs"]
    assert res["complete"] is True and res["checked_at"]
    assert all(i["status"] == "pass" for i in res["items"]), res
    assert all(i["detail"] for i in res["items"])
    assert all(i["consequence"] is None for i in res["items"])
    assert res["first_task_suggestion"] is None
    got = items(res)
    assert got["has_test_command"]["value"] == "pytest -q"
    assert got["repo_size"]["value"] == 5 * 1024 * 1024
    assert got["open_mrs"]["value"] == 0


def test_assessment_is_read_only(cfg):  # I7-R3: the broker only reads
    seen: list[httpx.Request] = []
    run(cfg, gitlab(), seen)
    assert seen and {r.method for r in seen} == {"GET"}


def test_no_ci_is_marked_with_its_consequence_and_a_first_task_suggestion(cfg):  # I7-R3
    res = run(cfg, gitlab(ci=None))
    got = items(res)
    assert got["has_ci"]["status"] == "fail"
    assert "驗證" in got["has_ci"]["consequence"]
    assert got["has_test_command"]["status"] == "fail" and got["has_test_command"]["consequence"]
    assert "補 CI" in res["first_task_suggestion"]
    assert res["complete"] is True   # a failed item never makes the assessment incomplete: it does not block the next step


def test_main_not_protected_or_force_push_is_marked(cfg):  # I7-R3
    got = items(run(cfg, gitlab(protected=None)))
    assert got["main_protected"]["status"] == "fail" and got["main_protected"]["consequence"]
    got = items(run(cfg, gitlab(protected={"name": "main", "allow_force_push": True, "push_access_levels": [{"access_level": 40}]})))
    assert got["main_protected"]["status"] == "fail"
    got = items(run(cfg, gitlab(protected={"name": "main", "allow_force_push": False, "push_access_levels": [{"access_level": 30}]})))
    assert got["main_protected"]["status"] == "fail"


def test_no_main_branch_fails_main_and_everything_read_from_main(cfg):  # I7-R3
    res = run(cfg, gitlab(branch=None, protected=None))
    got = items(res)
    assert got["has_main"]["status"] == "fail" and got["has_main"]["consequence"]
    for name in ("main_protected", "has_ci", "has_test_command"):
        assert got[name]["status"] == "fail", name
        assert got[name]["consequence"], name
    assert res["first_task_suggestion"]
    assert res["complete"] is True


def test_open_merge_requests_and_repo_size_are_reported_with_consequences(cfg):  # I7-R3
    got = items(run(cfg, gitlab(mrs=[{"iid": n} for n in range(3)], project={"id": 42, "statistics": {"repository_size": 3 * 1024 ** 3}})))
    assert got["open_mrs"]["value"] == 3 and got["open_mrs"]["status"] == "warn" and got["open_mrs"]["consequence"]
    assert got["repo_size"]["value"] == 3 * 1024 ** 3 and got["repo_size"]["status"] == "warn" and got["repo_size"]["consequence"]
    got = items(run(cfg, gitlab(mrs=[{"iid": n} for n in range(100)])))
    assert got["open_mrs"]["value"] == 100 and "100" in got["open_mrs"]["detail"]
    got = items(run(cfg, gitlab(project={"id": 42})))
    assert got["repo_size"]["status"] == "unknown" and got["repo_size"]["value"] is None


@pytest.mark.parametrize(("ci", "package", "makefile", "found"), [
    ("test:\n  script:\n    - npm test\n", None, None, "npm test"),
    ("build:\n  script:\n    - go build ./...\n    - go test ./...\n", None, None, "go test ./..."),
    ("build:\n  script:\n    - make\n", None, None, None),
    (None, json.dumps({"scripts": {"test": "vitest run"}}), None, "npm test"),
    (None, json.dumps({"scripts": {"test": 'echo "Error: no test specified" && exit 1'}}), None, None),
    (None, "not json", None, None),
    (None, None, "all:\n\tcc main.c\ntest:\n\t./run-tests\n", "make test"),
    (None, None, "all:\n\tcc main.c\n", None),
])
def test_test_command_detection(ci, package, makefile, found):  # I7-R3
    assert imports.find_test_command(ci, package, makefile) == found


def test_test_command_found_outside_ci_still_suggests_ci(cfg):  # I7-R3
    res = run(cfg, gitlab(ci=None, makefile={"encoding": "base64", "content": b64("test:\n\tpytest\n")}))
    got = items(res)
    assert got["has_test_command"]["status"] == "pass" and got["has_test_command"]["value"] == "make test"
    assert got["has_ci"]["status"] == "fail"
    assert "補 CI" in res["first_task_suggestion"]


@pytest.mark.parametrize("state", [{"down": True}, {"tls": True}])
def test_gitlab_unreachable_makes_the_assessment_incomplete_never_a_pass(cfg, state):  # I7-R3, I7-R9
    res = run(cfg, gitlab(**state))
    assert res["complete"] is False and res["error"]
    assert {i["status"] for i in res["items"]} == {"unknown"}


def test_bad_token_makes_the_assessment_incomplete(cfg, tmp_path):  # I7-R3
    bad = git_gitlab.GitLabConfig(url=cfg.url, project_id=42, project_path="team/app", token="other", ca_file=cfg.ca_file)  # noqa: S106
    res = imports.assess(bad, transport(gitlab()))
    assert res["complete"] is False and "401" in res["error"]
    assert "other" not in json.dumps(res)


# ---------------------------------------------------------------- step states (I7-R9, I7-R7, I7-R3)
TARGET = str(uuid.uuid4())
PROJECT = str(uuid.uuid4())


def row(**over: Any) -> dict[str, Any]:
    r: dict[str, Any] = {"id": str(uuid.uuid4()), "repo_target_id": TARGET, "project_id": None, "assessment": None, "steps": {}}
    r.update(over)
    return r


def facts(**over: Any) -> dict[str, Any]:
    f: dict[str, Any] = {"repo_binding": None, "repo_target_id": None, "locked": False, "agents": [], "fleet_admin": True}
    f.update(over)
    return f


def states(r: dict[str, Any], f: dict[str, Any]) -> list[tuple[str, str]]:
    out = imports.steps(r, f)
    assert [s["step"] for s in out] == [1, 2, 3, 4, 5, 6, 7]
    assert [s["key"] for s in out] == list(imports.STEP_KEYS)
    for s in out:   # every step tells done / todo / blocked and, unless done, why
        assert s["status"] in ("done", "todo", "blocked")
        assert (s["reason"] is None) == (s["status"] == "done"), s
    return [(s["key"], s["status"]) for s in out]


def test_fresh_import_only_the_repo_is_done(tmp_path):  # I7-R9
    assert states(row(), facts()) == [("repo", "done"), ("assess", "todo"), ("board", "todo"), ("repository", "blocked"),
                                      ("grants", "blocked"), ("agents", "blocked"), ("spec", "blocked")]


def test_a_failed_assessment_does_not_block_the_next_step():  # I7-R3
    a = {"complete": True, "items": [{"name": "has_ci", "status": "fail"}], "first_task_suggestion": "補 CI 與基本測試"}
    got = dict(states(row(assessment=a), facts()))
    assert got["assess"] == "done" and got["board"] == "todo"


def test_an_incomplete_assessment_stays_todo_with_the_reason():  # I7-R9
    out = imports.steps(row(assessment={"complete": False, "items": [], "error": "連不到 GitLab"}), facts())
    assert out[1]["status"] == "todo" and "連不到 GitLab" in out[1]["reason"]


def test_states_resume_from_what_exists():  # I7-R9
    r = row(project_id=PROJECT, assessment={"complete": True, "items": []},
            steps={"grants": {"count": 1}, "spec": {"mode": "self"}})
    f = facts(repo_binding="gitlab", repo_target_id=TARGET, agents=[{"capabilities": ["dev", "review", "validation"]}])
    assert states(r, f) == [("repo", "done"), ("assess", "done"), ("board", "done"), ("repository", "done"),
                            ("grants", "done"), ("agents", "todo"), ("spec", "done")]


def test_repository_bound_elsewhere_and_locked_is_blocked():  # I7-R9
    got = imports.steps(row(project_id=PROJECT), facts(repo_binding="gitlab", repo_target_id=str(uuid.uuid4()), locked=True))
    assert got[3]["status"] == "blocked" and got[3]["reason"]
    got = imports.steps(row(project_id=PROJECT), facts(repo_binding="local"))
    assert got[3]["status"] == "todo"


def test_agents_step_without_fleet_admin_asks_an_administrator_and_nothing_else_changes():  # I7-R7
    r = row(project_id=PROJECT)
    admin_view, user_view = imports.steps(r, facts()), imports.steps(r, facts(fleet_admin=False))
    assert admin_view[5]["status"] == "todo"
    assert user_view[5]["status"] == "blocked" and user_view[5]["code"] == "needs_fleet_admin" and "請管理員完成" in user_view[5]["reason"]
    for a, b in zip(admin_view, user_view, strict=True):
        if a["key"] != "agents":
            assert (a["status"], a["reason"]) == (b["status"], b["reason"])


def test_missing_capabilities_hint():  # I7-R7
    assert imports.missing_capabilities([]) == ["dev", "review", "validation"]
    assert imports.missing_capabilities([["dev"], ["review", "dev"]]) == ["validation"]
    assert imports.missing_capabilities([["dev", "review", "validation"]]) == []
    got = imports.steps(row(project_id=PROJECT, steps={"agents": {"count": 1}}), facts(agents=[{"capabilities": ["dev"]}]))
    assert got[5]["status"] == "done"
    assert got[5]["missing_capabilities"] == ["review", "validation"] and "review" in got[5]["hint"]
    ok = imports.steps(row(project_id=PROJECT), facts(agents=[{"capabilities": ["dev", "review", "validation"]}]))
    assert ok[5]["missing_capabilities"] == [] and ok[5]["hint"] is None


# ---------------------------------------------------------------- step 3: existing board mapping (I7-R4)
LISTS = {"backlog": "1", "ready": "2", "running": "3", "waiting": "4", "review": "5", "done": "6"}


def test_existing_board_mapping_needs_six_separate_lists_of_that_board():  # I7-R4
    assert imports.validate_list_mapping(dict(LISTS), set(LISTS.values())) == LISTS
    bad = [{k: v for k, v in LISTS.items() if k != "waiting"}, {**LISTS, "extra": "7"}, {**LISTS, "waiting": "3"},
           {**LISTS, "done": "x1"}, {**LISTS, "done": 6}, "nope"]
    for m in bad:
        with pytest.raises(ApiError) as e:
            imports.validate_list_mapping(m, set(LISTS.values()) | {"7"})
        assert e.value.status == 400, m
    with pytest.raises(ApiError) as e:
        imports.validate_list_mapping({**LISTS, "done": "99"}, set(LISTS.values()))
    assert e.value.status == 400


# ---------------------------------------------------------------- step 3 / step 7 hand-off to package E3 (fakes)
class Res:
    def __init__(self, rows: list[dict[str, Any]], rowcount: int = 0) -> None:
        self.rows, self.rowcount = rows, rowcount

    def fetchone(self) -> dict[str, Any] | None:
        return self.rows[0] if self.rows else None

    def fetchall(self) -> list[dict[str, Any]]:
        return self.rows


class FakeConn:
    """Answers the few statements a step runs; records every write."""

    def __init__(self, imp: dict[str, Any], roles: tuple[str, ...] = ("project_creator",), project_role: str | None = "owner") -> None:
        self.imp, self.roles, self.project_role = imp, roles, project_role
        self.writes: list[tuple[str, Any]] = []

    def execute(self, sql: str, params: Any = None) -> Res:
        s = " ".join(sql.split())
        if "from engine.project_imports" in s and s.startswith("select"):
            return Res([dict(self.imp)])
        if "from engine.user_roles" in s:
            return Res([{"x": 1}] if params[1] in self.roles else [])
        if "from engine.project_grants" in s and s.startswith("select"):
            return Res([{"role": self.project_role}] if self.project_role else [])
        self.writes.append((s, params))
        if s.startswith("update engine.project_imports"):
            if "project_id = %s" in s:
                self.imp["project_id"] = params[0]
            return Res([dict(self.imp)], 1)
        return Res([], 1)


USER = {"id": str(uuid.uuid4()), "username": "alice"}


def plain(params: Any) -> str:
    """The parameters of a write as text (a psycopg Jsonb wrapper is unwrapped to its value)."""
    return json.dumps([getattr(p, "obj", p) for p in params or []], default=str)


def test_step3_creates_the_board_once_with_the_import_key(monkeypatch):  # I7-R4, I7-R9
    calls: list[dict[str, Any]] = []
    pid = str(uuid.uuid4())

    def fake_create(conn, cfg, **kw):  # type: ignore[no-untyped-def]
        calls.append(kw)
        return pid

    monkeypatch.setattr(board_factory, "create_project", fake_create)
    imp = row(created_by=USER["id"])
    conn = FakeConn(imp)
    imports.create_board(conn, None, USER, imp["id"], "My app", "cid-1")  # type: ignore[arg-type]
    assert len(calls) == 1
    assert calls[0]["key"] == f"import:{imp['id']}" and calls[0]["name"] == "My app" and calls[0]["owner_id"] == USER["id"]
    assert conn.imp["project_id"] == pid
    assert any("insert into engine.audit" in w[0] for w in conn.writes)
    imports.create_board(conn, None, USER, imp["id"], "My app", "cid-2")  # type: ignore[arg-type]
    assert len(calls) == 1, "a re-run never creates a second board"


def test_step3_name_is_validated(monkeypatch):  # I7-R4
    monkeypatch.setattr(board_factory, "create_project", lambda *a, **k: pytest.fail("must not be called"))
    imp = row(created_by=USER["id"])
    for bad in ("", " ", "x" * 101):
        with pytest.raises(ApiError) as e:
            imports.create_board(FakeConn(imp), None, USER, imp["id"], bad, "cid")  # type: ignore[arg-type]
        assert e.value.status == 400


def test_steps_are_only_for_the_importer_who_may_still_import(monkeypatch):  # I7-R1, I7-R10
    monkeypatch.setattr(board_factory, "create_project", lambda *a, **k: pytest.fail("must not be called"))
    imp = row(created_by=str(uuid.uuid4()))
    with pytest.raises(ApiError) as e:   # someone else's import: a repo_admin sees it but cannot act on it
        imports.create_board(FakeConn(imp, roles=("repo_admin",)), None, USER, imp["id"], "x", "cid")  # type: ignore[arg-type]
    assert e.value.status == 403
    with pytest.raises(ApiError) as e:   # someone else's import, no admin role: it does not exist
        imports.create_board(FakeConn(imp, roles=("project_creator",)), None, USER, imp["id"], "x", "cid")  # type: ignore[arg-type]
    assert e.value.status == 404
    mine = row(created_by=USER["id"])
    with pytest.raises(ApiError) as e:   # own import after losing project_creator
        imports.create_board(FakeConn(mine, roles=()), None, USER, mine["id"], "x", "cid")  # type: ignore[arg-type]
    assert e.value.status == 403


def test_step7_ai_asks_planning_once_and_self_is_just_done(monkeypatch):  # I7-R8
    calls: list[dict[str, Any]] = []
    rid = str(uuid.uuid4())

    def fake_draft(conn, **kw):  # type: ignore[no-untyped-def]
        calls.append(kw)
        return rid

    monkeypatch.setattr(planning, "request_spec_draft", fake_draft)
    a = {"complete": True, "items": [], "first_task_suggestion": "補 CI 與基本測試"}
    imp = row(created_by=USER["id"], project_id=PROJECT, assessment=a)
    conn = FakeConn(imp)
    imports.first_spec(conn, USER, imp["id"], "ai", "請先看 README", "cid")
    assert len(calls) == 1 and calls[0]["project_id"] == PROJECT and calls[0]["user"] == USER
    assert "請先看 README" in calls[0]["note"] and "補 CI" in calls[0]["note"]
    saved = [w for w in conn.writes if w[0].startswith("update engine.project_imports")]
    assert saved and rid in plain(saved[-1][1])
    conn.imp["steps"] = {"spec": {"mode": "ai", "request_id": rid}}
    imports.first_spec(conn, USER, imp["id"], "ai", None, "cid")
    assert len(calls) == 1, "asking again does not queue a second draft"

    monkeypatch.setattr(planning, "request_spec_draft", lambda *a, **k: pytest.fail("self-written needs no planning agent"))
    imp2 = row(created_by=USER["id"], project_id=PROJECT)
    conn2 = FakeConn(imp2)
    imports.first_spec(conn2, USER, imp2["id"], "self", None, "cid")
    assert any('"self"' in plain(w[1]) for w in conn2.writes if w[0].startswith("update engine.project_imports"))


def test_step7_needs_the_board_and_owner(monkeypatch):  # I7-R8, I7-R9
    monkeypatch.setattr(planning, "request_spec_draft", lambda *a, **k: pytest.fail("must not be called"))
    imp = row(created_by=USER["id"])
    with pytest.raises(ApiError) as e:
        imports.first_spec(FakeConn(imp), USER, imp["id"], "ai", None, "cid")
    assert e.value.status == 409
    imp = row(created_by=USER["id"], project_id=PROJECT)
    with pytest.raises(ApiError) as e:
        imports.first_spec(FakeConn(imp, project_role="operator"), USER, imp["id"], "ai", None, "cid")
    assert e.value.status == 403
    with pytest.raises(ApiError) as e:
        imports.first_spec(FakeConn(imp), USER, imp["id"], "maybe", None, "cid")
    assert e.value.status == 400


def test_spec_note_carries_the_ci_suggestion():  # I7-R3, I7-R8
    note = imports.spec_note({"first_task_suggestion": "補 CI 與基本測試"}, None)
    assert "現況" in note and "補 CI" in note
    assert "補 CI" not in imports.spec_note({"first_task_suggestion": None}, "hello")
    assert "hello" in imports.spec_note(None, "hello")


# ---------------------------------------------------------------- scripts/import-repo.sh (I7-R11)
SCRIPT = ROOT / "scripts" / "import-repo.sh"


def fake_tools(tmp: Path) -> tuple[Path, Path]:
    """curl / git / docker that only record that they were called: a refused run must touch nothing."""
    bin_dir, log = tmp / "bin", tmp / "called.log"
    bin_dir.mkdir()
    for tool in ("curl", "git", "docker"):
        f = bin_dir / tool
        f.write_text(f'#!/bin/sh\necho {tool} >> "{log}"\nexit 0\n')
        f.chmod(0o755)
    return bin_dir, log


def run_script(tmp: Path, env: dict[str, str], *args: str) -> subprocess.CompletedProcess[str]:
    bin_dir, _ = fake_tools(tmp)
    base = {"PATH": f"{bin_dir}:/usr/bin:/bin", "CC_STATE_DIR": str(tmp / "state"), "HOME": str(tmp)}
    (tmp / "state").mkdir(exist_ok=True)
    return subprocess.run(["bash", str(SCRIPT), *args], env={**base, **env}, capture_output=True, text=True, timeout=30, check=False)


def gitlab_env(tmp: Path, **over: str) -> None:
    ca = tmp / "ca.crt"
    ca.write_text("x")
    vals = {"CC_GITLAB_STACK": "ccs4", "CC_GITLAB_PORT": "47343", "CC_GITLAB_URL": "https://gitlab.ccs4.test:47343",
            "CC_GITLAB_INTERNAL_URL": "https://gitlab.ccs4.test", "CC_GITLAB_CA_FILE": str(ca), "CC_GITLAB_ROOT_TOKEN": TOKEN,
            "CC_GITLAB_WEBHOOK_TOKEN": "hook"}
    vals.update(over)
    (tmp / "state").mkdir(exist_ok=True)
    (tmp / "state" / "gitlab.env").write_text("".join(f"{k}={v}\n" for k, v in vals.items()))
    os.chmod(tmp / "state" / "gitlab.env", 0o600)
    (tmp / "state" / "s1.env").write_text("CC_STACK_NAME=ccs1\n")


def source_repo(tmp: Path) -> Path:
    r = tmp / "src"
    r.mkdir()
    return r


@pytest.mark.parametrize(("env", "glenv"), [
    ({"CC_STACK_NAME": "prod"}, {}),                                       # not a test stack
    ({"CC_STACK_NAME": "ccs1", "CC_PLANKA_PORT": "443"}, {}),               # outside the reserved test ports
    ({}, {"CC_GITLAB_URL": "https://gitlab.corp.example"}),                # not the sandbox GitLab
    ({}, {"CC_GITLAB_URL": "https://gitlab.ccs4.test:443"}),               # sandbox name, production port
    ({}, {"CC_GITLAB_STACK": "gitlab-prod"}),                              # not a sandbox stack
])
def test_import_repo_refuses_anything_but_the_sandbox(tmp_path: Path, env: dict[str, str], glenv: dict[str, str]):  # I7-R11
    gitlab_env(tmp_path, **glenv)
    p = run_script(tmp_path, {"CC_STAGE": "S1", **env}, "--repo", str(source_repo(tmp_path)), "--path", "cc-import/app")
    assert p.returncode != 0
    assert "refus" in p.stderr.lower()
    assert not (tmp_path / "called.log").exists(), "refused before any network or git call"
    assert TOKEN not in p.stdout + p.stderr


def test_import_repo_refuses_without_a_sandbox_env(tmp_path: Path):  # I7-R11
    (tmp_path / "state").mkdir()
    (tmp_path / "state" / "s1.env").write_text("CC_STACK_NAME=ccs1\n")
    p = run_script(tmp_path, {"CC_STAGE": "S1"}, "--repo", str(source_repo(tmp_path)), "--path", "cc-import/app")
    assert p.returncode != 0 and "gitlab.env" in p.stderr
    assert not (tmp_path / "called.log").exists()


@pytest.mark.parametrize("path", ["../etc", "app", "a/b/c/d/e", "-x/y", "a b/c"])
def test_import_repo_validates_the_project_path(tmp_path: Path, path: str):  # I7-R11
    gitlab_env(tmp_path)
    p = run_script(tmp_path, {"CC_STAGE": "S1"}, "--repo", str(source_repo(tmp_path)), "--path", path)
    assert p.returncode == 64, p.stderr
    assert not (tmp_path / "called.log").exists()
