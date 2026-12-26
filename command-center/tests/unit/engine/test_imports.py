"""ADR-0024 import wizard (F5), pure parts: the step-2 assessment, step states, list mapping, step 3 / step 7 hand-off to
package E3 (board_factory / planning are replaced by fakes here), and the sandbox-only guard of scripts/import-repo.sh."""
from __future__ import annotations

import base64
import json
import os
import shutil
import ssl
import subprocess
import sys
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
        body = state[key]
        if key == "mrs":   # GitLab pages lists: per_page at most 100, page from 1
            per = min(int(req.url.params.get("per_page", "20")), 100)
            page = int(req.url.params.get("page", "1"))
            body = body[(page - 1) * per: page * per]
        return httpx.Response(200, content=json.dumps(body).encode(), headers={"content-type": "application/json"})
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
    assert got["has_test_command"]["value"] == "pytest"   # RE5-1: a fixed tool name, never the command line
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


@pytest.mark.parametrize("n", [101, 250, 300, 499])
def test_open_merge_requests_are_the_real_total(cfg, n):  # RE5-11: not capped at the first page of 100
    seen: list[httpx.Request] = []
    got = items(run(cfg, gitlab(mrs=[{"iid": i} for i in range(n)]), seen))
    assert got["open_mrs"]["value"] == n and str(n) in got["open_mrs"]["detail"]
    assert got["open_mrs"]["detail"] == f"{n} 個未合併的 MR"  # FIX-E5B-15
    assert {r.method for r in seen} == {"GET"}


@pytest.mark.parametrize("n", [500, 501])
def test_full_fifth_page_is_a_lower_bound(cfg, n):  # FIX-E5B-14
    seen: list[httpx.Request] = []
    result = run(cfg, gitlab(mrs=[{}] * n), seen)
    pages = [r.url.params["page"] for r in seen if r.url.path.endswith("/merge_requests")]
    assert pages == ["1", "2", "3", "4", "5"]
    for report in (result, imports.public_assessment(result)):
        assert report is not None
        mr = items(report)["open_mrs"]
        assert mr["value"] == 500 and mr["detail"] == "至少 500 個未合併的 MR"


SECRET_ARG = "hunter2-SECRET-ci-arg-7731"  # noqa: S105 - synthetic


@pytest.mark.parametrize("ci", [
    f"unit:\n  script:\n    - pytest -q --db-password={SECRET_ARG}\n",
    f"unit:\n  script:\n    - python -m pytest --token {SECRET_ARG} tests/\n",
    f"unit:\n  script: npm run test -- --key={SECRET_ARG}\n",
])
def test_test_command_never_carries_repo_text(cfg, ci):  # RE5-1: only a fixed tool name leaves the assessment
    res = run(cfg, gitlab(ci={"encoding": "base64", "content": b64(ci)}))
    got = items(res)
    assert got["has_test_command"]["status"] == "pass"
    assert got["has_test_command"]["value"] in imports.TEST_TOOLS
    assert SECRET_ARG not in json.dumps(res, ensure_ascii=False)


def test_a_stored_assessment_is_cleaned_before_it_is_shown_or_saved():  # RE5-1: rows written before the fix
    legacy = {"complete": True, "checked_at": "2026-12-26T00:00:00+00:00", "error": None, "first_task_suggestion": None,
              "items": [{"name": "has_test_command", "status": "pass", "detail": f"測試指令：pytest --pw={SECRET_ARG}",
                         "value": f"pytest --pw={SECRET_ARG}", "consequence": None},
                        {"name": "open_mrs", "status": "pass", "detail": "沒有未合併的 MR", "value": 0, "consequence": None},
                        {"name": "x-extra", "status": "pass", "detail": SECRET_ARG, "value": SECRET_ARG, "consequence": None}],
              "extra": SECRET_ARG}
    clean = imports.public_assessment(legacy)
    assert clean is not None and SECRET_ARG not in json.dumps(clean, ensure_ascii=False)
    got = {i["name"]: i for i in clean["items"]}
    assert set(got) <= set(imports.ASSESS_ITEMS)
    assert got["has_test_command"]["value"] == "pytest" and got["has_test_command"]["status"] == "pass"
    assert got["open_mrs"]["value"] == 0
    weird = {**legacy, "items": [{"name": "has_test_command", "status": "pass", "detail": "x", "value": f"{SECRET_ARG}", "consequence": None}]}
    got = {i["name"]: i for i in imports.public_assessment(weird)["items"]}   # type: ignore[index]
    assert got["has_test_command"]["value"] is None and SECRET_ARG not in json.dumps(got, ensure_ascii=False)
    assert imports.public_assessment(None) is None


@pytest.mark.parametrize("payload", ["arbitrary-row-text", "glpat-FAKE-marker", "pytest --flag=marker"])
def test_public_assessment_rebuilds_all_details(cfg, payload):  # FIX-E5B-13
    expected = run(cfg, gitlab(mrs=[{}] * 3))
    dirty = {**expected, "error": payload, "items": [{**item, "detail": payload} for item in expected["items"]]}
    clean = imports.public_assessment(dirty)
    assert payload not in json.dumps(clean, ensure_ascii=False)
    assert clean == expected


def test_incomplete_error_is_safe_in_assessment_and_steps(cfg):  # FIX-E5B-13
    failed = run(cfg, gitlab(down=True))
    assert imports.public_assessment(failed) == failed
    dirty = {**failed, "error": failed["error"] + " ; echo row-marker"}
    clean = imports.public_assessment(dirty)
    assert clean and clean["error"] and "row-marker" not in json.dumps(clean)
    assert "row-marker" not in json.dumps(imports.steps(row(assessment=dirty), facts()))


def test_migration_0026_hides_assessment_from_the_read_only_role():  # RE5-1
    src = (ROOT / "engine/cc_engine/db/migrations/versions/0026_p2_imports.py").read_text()
    flat = " ".join(src.split()).lower()
    assert "revoke all on engine.project_imports from cc_engine_ro" in flat
    grant = flat.split("grant select (", 1)[1].split(")", 1)[0]
    cols = {c.strip() for c in grant.split(",")}
    assert "id" in cols and "assessment" not in cols and "steps" not in cols
    assert "on engine.project_imports to cc_engine_ro" in flat


@pytest.mark.parametrize(("ci", "package", "makefile", "found"), [
    ("test:\n  script:\n    - npm test\n", None, None, "npm test"),
    ("build:\n  script:\n    - go build ./...\n    - go test ./...\n", None, None, "go test"),
    ("build:\n  script:\n    - make\n", None, None, None),
    # RE5-12: comments and descriptive text are not commands
    ("# TODO: run pytest here\nbuild:\n  script:\n    - make\n", None, None, None),
    ("build:\n  script:\n    - make  # pytest later\n", None, None, None),
    ("build:\n  # - pytest -q\n  script:\n    - make\n", None, None, None),
    ("variables:\n  NOTE: \"we should add pytest\"\nbuild:\n  description: runs pytest one day\n  script:\n    - make\n", None, None, None),
    ("build:\n  script:\n    - |\n      # pytest disabled\n      make\n", None, None, None),
    # real commands in every script form
    ("unit:\n  script: pytest -q\n", None, None, "pytest"),
    ("unit:\n  script: [\"make\", \"pytest -q\"]\n", None, None, "pytest"),
    ("unit:\n  script:\n  - cargo test\n", None, None, "cargo test"),
    ("unit:\n  before_script:\n    - pip install .\n  script:\n    - |\n      make build\n      python -m pytest tests\n", None, None, "pytest"),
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


def agent(caps: list[str], state: str = "idle") -> dict[str, Any]:
    return {"id": str(uuid.uuid4()), "unix_user": "codex-ai01", "capabilities": caps, "state": state}


@pytest.mark.parametrize("held", ["disabled", "draining", "quarantined", "auth_required"])
def test_only_agents_that_can_take_work_count(held):  # RE5-9: fleet.HELD agents are assigned but cannot take work
    dev, val = agent(["dev", "review"]), agent(["validation"], held)
    got = imports.steps(row(project_id=PROJECT, steps={"agents": {"count": 2}}), facts(agents=[dev, val]))[5]
    assert got["missing_capabilities"] == ["validation"] and "validation" in got["hint"]
    assert {a["id"] for a in got["assigned_agents"]} == {dev["id"], val["id"]}
    assert [a["id"] for a in got["available_agents"]] == [dev["id"]]
    assert {a["id"]: a["available"] for a in got["assigned_agents"]} == {dev["id"]: True, val["id"]: False}
    offline = imports.steps(row(project_id=PROJECT), facts(agents=[dev, agent(["validation"], "offline")]))[5]
    assert offline["missing_capabilities"] == []   # offline is not an admin decision: it still takes work when it is back


# ---------------------------------------------------------------- step 1 choice / step 4 (integrator note on 待確認 1)
def check(ok: bool, **statuses: str) -> dict[str, Any]:
    return {"ok": ok, "checked_at": "2026-12-26T00:00:00+00:00", "checks": [{"name": n, "status": s, "detail": ""} for n, s in statuses.items()]}


CONN_OK = {"secrets": "pass", "tls": "pass", "token": "pass", "project": "pass"}


def test_a_target_is_selectable_once_the_connection_items_passed():  # I7-R2 / ADR-0024 §2.1
    assert imports.target_selectable({"last_check": None}) == (False, imports.NOT_CHECKED)
    assert imports.target_selectable({"last_check": check(True, tls="pass")})[0] is True
    no_ci = check(False, **CONN_OK, permission="pass", main_protected="fail", webhook="fail", ci="fail")
    assert imports.target_selectable({"last_check": no_ci}) == (True, None)
    for bad in ("secrets", "tls", "token", "project"):
        ok, why = imports.target_selectable({"last_check": check(False, **{**CONN_OK, bad: "fail"})})
        assert ok is False and bad in why
    ok, why = imports.target_selectable({"last_check": check(False, tls="fail")})
    assert ok is False and why


def test_step4_shows_why_binding_waits_for_a_full_check():  # integrator note: no CI / unprotected main blocks only step 4
    tc = imports.check_summary({"last_check": check(False, **CONN_OK, permission="pass", main_protected="fail", ci="fail")})
    got = imports.steps(row(project_id=PROJECT), facts(target_check=tc))
    assert got[3]["status"] == "blocked" and got[3]["code"] == "target_not_checked"
    assert "main_protected" in got[3]["reason"] and "ci" in got[3]["reason"]
    assert [s["status"] for s in got if s["key"] in ("assess", "board", "grants", "agents", "spec")] == ["todo", "done", "todo", "todo", "todo"]
    ok = imports.steps(row(project_id=PROJECT), facts(target_check=imports.check_summary({"last_check": check(True, **CONN_OK)})))
    assert ok[3]["status"] == "todo"


def test_target_choice_has_only_what_choosing_needs():  # RE5-4
    t = {"id": uuid.uuid4(), "connection_id": uuid.uuid4(), "gitlab_project_id": 7, "project_path": "team/app", "mirror_key": "gl-7",
         "version": 3, "connection_name": "sandbox", "base_url": "https://gitlab.ccs4.test", "public_url": None, "secret_ref": "sandbox",
         "last_check": check(False, tls="fail")}
    c = imports.target_choice(t)
    assert set(c) == {"id", "connection_name", "project_path", "gitlab_project_id", "selectable", "reason", "checked_at"}
    assert c["selectable"] is False and c["reason"] and c["id"] == str(t["id"])


def test_grants_and_agents_say_they_only_add():  # integrator note on 待確認 2
    got = imports.steps(row(project_id=PROJECT), facts())
    assert got[4]["additive_only"] is True and got[5]["additive_only"] is True


# ---------------------------------------------------------------- step 7 real progress (RE5-7)
def proposal(status: str, active: bool = False, **over: Any) -> dict[str, Any]:
    return {"status": status, "active": active, "reason": over.get("reason"), "revision_id": over.get("revision_id")}


def spec_step(p: dict[str, Any] | None, plan: bool = True, mode: str = "ai") -> dict[str, Any]:
    r = row(project_id=PROJECT, steps={"spec": {"mode": mode, "request_id": str(uuid.uuid4())}})
    return imports.steps(r, facts(spec_request=p, plan_agent_available=plan))[6]


def test_ai_draft_is_done_only_when_the_draft_exists():  # RE5-7
    got = spec_step(proposal("planning"))
    assert got["status"] == "todo" and got["spec_state"] == "requested" and got["reason"]
    got = spec_step(proposal("planning", active=True))
    assert got["status"] == "todo" and got["spec_state"] == "planning"
    got = spec_step(proposal("needs_input"))
    assert got["status"] == "todo" and got["spec_state"] == "needs_input"
    got = spec_step(proposal("failed", reason="provider_failed"))
    assert got["status"] == "todo" and got["spec_state"] == "failed" and "重新" in got["reason"] and "我自己寫" in got["reason"]
    rev = str(uuid.uuid4())
    got = spec_step(proposal("drafted", revision_id=rev))
    assert got["status"] == "done" and got["spec_state"] == "drafted" and got["revision_id"] == rev
    assert spec_step(None)["spec_state"] == "failed"   # a request that is gone can be asked again
    assert spec_step(None, mode="self")["status"] == "done"


def test_no_plan_agent_is_pointed_out():  # RE5-7
    got = spec_step(proposal("planning"), plan=False)
    assert got["plan_agent_available"] is False and "plan" in got["hint"]
    assert spec_step(proposal("planning"), plan=True)["hint"] is None
    assert spec_step(proposal("drafted"), plan=False)["hint"] is None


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


def test_mapping_shape_is_checked_without_the_board():  # RE5-6: 400 before Planka is asked
    assert imports.check_mapping_shape(dict(LISTS)) == LISTS
    for m in ({k: v for k, v in LISTS.items() if k != "waiting"}, {**LISTS, "waiting": "3"}, {**LISTS, "done": "x"}, [], {}):
        with pytest.raises(ApiError) as e:
            imports.check_mapping_shape(m)
        assert e.value.status == 400, m


def board_with(members: list[dict[str, str]]) -> dict[str, Any]:
    return {"item": {"id": "900", "name": "B", "projectId": "800"},
            "included": {"lists": [{"id": v} for v in LISTS.values()], "boardMemberships": members}}


def refusal(fn: Any) -> tuple[int, str, str, str]:
    with pytest.raises(ApiError) as e:
        fn()
    return e.value.status, e.value.code, e.value.message, json.dumps(e.value.details, sort_keys=True)


def test_only_an_editor_of_the_board_may_bind_it_and_every_refusal_looks_the_same():  # RE5-6
    me = "501"
    editor = board_with([{"userId": me, "role": "editor"}])
    assert imports.require_board_editor(editor, me, "900") is None
    refusals = {
        refusal(lambda: imports.require_board_editor(editor, None, "900")),                                    # no Planka identity
        refusal(lambda: imports.require_board_editor(board_with([{"userId": "777", "role": "editor"}]), me, "900")),  # not a member
        refusal(lambda: imports.require_board_editor(board_with([{"userId": me, "role": "viewer"}]), me, "900")),     # cannot edit
        refusal(lambda: imports.require_board_editor({}, me, "900")),                                          # odd answer
        refusal(lambda: (_ for _ in ()).throw(imports.board_unavailable("900"))),                              # not visible / missing
    }
    assert len(refusals) == 1, refusals
    status, code, _, _ = next(iter(refusals))
    assert status == 409 and code == "board_not_available"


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

    def __init__(self, imp: dict[str, Any], roles: tuple[str, ...] = ("project_creator",), project_role: str | None = "owner",
                 target: dict[str, Any] | None = None, proposal: dict[str, Any] | None = None) -> None:
        self.imp, self.roles, self.project_role, self.target, self.proposal = imp, roles, project_role, target, proposal
        self.writes: list[tuple[str, Any]] = []
        self.fail_on: str | None = None   # a write containing this text raises the error in self.fail_with

    def transaction(self) -> Any:
        import contextlib
        return contextlib.nullcontext()

    def execute(self, sql: str, params: Any = None) -> Res:
        s = " ".join(sql.split())
        if "from engine.project_imports" in s and s.startswith("select"):
            return Res([dict(self.imp)])
        if "from engine.user_roles" in s:
            return Res([{"x": 1}] if params[1] in self.roles else [])
        if "from engine.project_grants" in s and s.startswith("select"):
            return Res([{"role": self.project_role}] if self.project_role else [])
        if "from engine.repo_targets t join engine.repo_connections" in s and s.startswith("select"):
            return Res([dict(self.target)] if self.target else [])
        if "from engine.project_proposals" in s and s.startswith("select"):
            return Res([dict(self.proposal)] if self.proposal else [])
        if s.startswith("select 1 from engine.board_bindings"):
            return Res([])
        self.writes.append((s, params))
        if self.fail_on and self.fail_on in s:
            raise self.fail_with
        if s.startswith("insert into engine.projects"):
            return Res([{"id": str(uuid.uuid4())}], 1)
        if s.startswith("update engine.project_imports"):
            if "project_id = %s" in s:
                self.imp["project_id"] = params[0]
            if "assess_seq" in s:
                self.imp["steps"] = {**(self.imp.get("steps") or {}), "assess_seq": params[0]}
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
    conn.proposal = {"id": rid, "status": "planning", "reason": None, "revision_id": None, "active": False}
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


def test_step7_after_a_failed_draft_ask_again_or_write_it_yourself(monkeypatch):  # RE5-7
    calls: list[dict[str, Any]] = []
    new = str(uuid.uuid4())
    monkeypatch.setattr(planning, "request_spec_draft", lambda conn, **kw: calls.append(kw) or new)
    old = str(uuid.uuid4())
    failed = {"id": old, "status": "failed", "reason": "provider_failed", "revision_id": None, "active": False}
    imp = row(created_by=USER["id"], project_id=PROJECT, steps={"spec": {"mode": "ai", "request_id": old}})
    conn = FakeConn(imp, proposal=failed)
    imports.first_spec(conn, USER, imp["id"], "ai", None, "cid")
    assert len(calls) == 1
    assert new in plain([w for w in conn.writes if w[0].startswith("update engine.project_imports")][-1][1])
    conn = FakeConn(row(created_by=USER["id"], project_id=PROJECT, steps={"spec": {"mode": "ai", "request_id": old}}), proposal=failed)
    imports.first_spec(conn, USER, conn.imp["id"], "self", None, "cid")
    assert '"self"' in plain([w for w in conn.writes if w[0].startswith("update engine.project_imports")][-1][1])
    assert len(calls) == 1


def test_step7_cannot_switch_to_self_while_the_ai_is_still_drafting(monkeypatch):  # RE5-7
    monkeypatch.setattr(planning, "request_spec_draft", lambda *a, **k: pytest.fail("in flight: never a second request"))
    rid = str(uuid.uuid4())
    for status, active in (("planning", False), ("planning", True), ("needs_input", False)):
        p = {"id": rid, "status": status, "reason": None, "revision_id": None, "active": active}
        conn = FakeConn(row(created_by=USER["id"], project_id=PROJECT, steps={"spec": {"mode": "ai", "request_id": rid}}), proposal=p)
        with pytest.raises(ApiError) as e:
            imports.first_spec(conn, USER, conn.imp["id"], "self", None, "cid")
        assert e.value.status == 409 and e.value.code == "spec_draft_in_progress"
        imports.first_spec(conn, USER, conn.imp["id"], "ai", None, "cid")   # asking again: the same request
        assert not [w for w in conn.writes if w[0].startswith("update engine.project_imports")]


# ---------------------------------------------------------------- reading re-checks the caller (RE5-3)
def test_reading_rechecks_what_the_caller_may_do_now():  # RE5-3
    mine = row(created_by=USER["id"], project_id=PROJECT)
    assert imports.access(FakeConn(mine), USER, mine) == "full"
    assert imports.access(FakeConn(mine, roles=(), project_role="viewer"), USER, mine) == "full"   # still on the project
    for r in (mine, row(created_by=USER["id"])):   # lost project_creator and has no grant on the project
        with pytest.raises(ApiError) as e:
            imports.access(FakeConn(r, roles=(), project_role=None), USER, r)
        assert e.value.status == 404
    theirs = row(created_by=str(uuid.uuid4()), project_id=PROJECT)
    assert imports.access(FakeConn(theirs, roles=("repo_admin",), project_role=None), USER, theirs) == "full"
    assert imports.access(FakeConn(theirs, roles=("fleet_admin",), project_role=None), USER, theirs) == "fleet"
    assert imports.access(FakeConn(theirs, roles=("fleet_admin", "repo_admin"), project_role=None), USER, theirs) == "full"
    with pytest.raises(ApiError) as e:
        imports.access(FakeConn(theirs, roles=("project_creator",), project_role="owner"), USER, theirs)
    assert e.value.status == 404


def test_fleet_admin_sees_only_what_step6_needs():  # RE5-3
    a = agent(["dev"])
    r = row(created_by=str(uuid.uuid4()), project_id=PROJECT, assessment={"complete": True, "items": []}, steps={"grants": {"count": 2}})
    f = facts(agents=[a], grants=[{"username": "bob", "role": "owner"}], board_id="900")
    v = imports.fleet_view(r, imports.steps(r, f), "Imported app")
    assert set(v) == {"id", "view", "project_id", "project_name", "steps"}
    assert v["view"] == "fleet_admin" and v["project_name"] == "Imported app"
    assert [s["key"] for s in v["steps"]] == ["agents"]
    s = v["steps"][0]
    assert s["missing_capabilities"] == ["review", "validation"] and [x["id"] for x in s["assigned_agents"]] == [a["id"]]
    text = json.dumps(v, ensure_ascii=False)
    assert "bob" not in text and "900" not in text and TARGET not in text and "assessment" not in text


# ---------------------------------------------------------------- step 2 never saves a stale result (RE5-8)
def target(version: int = 3, ok: bool = True) -> dict[str, Any]:
    return {"id": TARGET, "version": version, "last_check": check(ok, **(CONN_OK if ok else {"tls": "fail"})),
            "gitlab_project_id": 42, "project_path": "team/app", "connection_name": "sandbox", "base_url": "https://x", "secret_ref": "s"}


GOOD = {"complete": True, "checked_at": "2026-12-26T00:00:00+00:00", "error": None, "first_task_suggestion": None,
        "items": [{"name": n, "status": "pass", "detail": "ok", "value": None, "consequence": None} for n in imports.ASSESS_ITEMS]}


def saved_assessment(conn: FakeConn) -> list[Any]:
    return [w for w in conn.writes if "set assessment" in w[0]]


def test_assessment_ticket_refuses_a_target_that_cannot_be_chosen():  # RE5-8
    imp = row(created_by=USER["id"])
    with pytest.raises(ApiError) as e:
        imports.begin_assessment(FakeConn(imp, target=target(ok=False)), USER, imp["id"])
    assert e.value.status == 409 and e.value.code == "target_not_checked"
    conn = FakeConn(imp, target=target())
    tgt, ticket = imports.begin_assessment(conn, USER, imp["id"])
    assert tgt["id"] == TARGET and ticket == {"seq": 1, "target_version": 3}
    _, again = imports.begin_assessment(conn, USER, imp["id"])
    assert again["seq"] == 2


def test_a_stale_assessment_is_dropped_with_409():  # RE5-8
    imp = row(created_by=USER["id"], steps={"assess_seq": 1})
    for tgt, code in ((target(version=4), "target_changed"), (target(ok=False), "target_changed"), (None, "target_changed")):
        conn = FakeConn(dict(imp), target=tgt)
        with pytest.raises(ApiError) as e:
            imports.save_assessment(conn, USER, imp["id"], GOOD, {"seq": 1, "target_version": 3}, "cid")
        assert e.value.status == 409 and e.value.code == code
        assert not saved_assessment(conn)
    newer = FakeConn(row(created_by=USER["id"], steps={"assess_seq": 2}), target=target())
    with pytest.raises(ApiError) as e:   # an earlier request that answers late never overwrites a newer one
        imports.save_assessment(newer, USER, newer.imp["id"], GOOD, {"seq": 1, "target_version": 3}, "cid")
    assert e.value.status == 409 and e.value.code == "assessment_superseded" and not saved_assessment(newer)
    conn = FakeConn(dict(imp), target=target())
    imports.save_assessment(conn, USER, imp["id"], GOOD, {"seq": 1, "target_version": 3}, "cid")
    assert len(saved_assessment(conn)) == 1


def test_saving_cleans_the_result_again():  # RE5-1: defence in depth, whatever produced the result
    bad = {**GOOD, "items": [*GOOD["items"][:3], {"name": "has_test_command", "status": "pass", "detail": f"pytest {SECRET_ARG}",
                                                    "value": f"pytest {SECRET_ARG}", "consequence": None}, *GOOD["items"][4:]]}
    conn = FakeConn(row(created_by=USER["id"], steps={"assess_seq": 1}), target=target())
    imports.save_assessment(conn, USER, conn.imp["id"], bad, {"seq": 1, "target_version": 3}, "cid")
    assert SECRET_ARG not in plain(saved_assessment(conn)[0][1])
    assert all(SECRET_ARG not in plain(w[1]) for w in conn.writes)


# ---------------------------------------------------------------- step 3 existing board: one project per board (RE5-10)
def test_a_board_taken_meanwhile_is_409_not_500():  # RE5-10
    import psycopg
    imp = row(created_by=USER["id"])
    conn = FakeConn(imp)
    conn.fail_on, conn.fail_with = "insert into engine.board_bindings", psycopg.errors.UniqueViolation("duplicate key")
    with pytest.raises(ApiError) as e:
        imports.bind_existing_board(conn, USER, imp["id"], board_with([]), "900", dict(LISTS), "cid")
    assert e.value.status == 409 and e.value.code == "board_already_bound"
    assert any("pg_advisory_xact_lock" in w[0] for w in conn.writes), "binds of one board are serialized"


# ---------------------------------------------------------------- list cursor (RE5-11)
def test_list_cursor_round_trip_and_bad_cursor():  # RE5-11
    from datetime import UTC, datetime
    at, iid = datetime(2026, 12, 26, 1, 2, 3, 456789, tzinfo=UTC), str(uuid.uuid4())
    assert imports.decode_cursor(imports.encode_cursor({"created_at": at, "id": iid})) == (at, iid)
    for bad in ("x", "", "e30", imports.encode_cursor({"created_at": at, "id": iid})[:-3] + "!!!"):
        with pytest.raises(ApiError) as e:
            imports.decode_cursor(bad)
        assert e.value.status == 400, bad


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
    return subprocess.run(["bash", str(SCRIPT), *args], env={**base, **env}, capture_output=True, text=True, timeout=60, check=False,
                          stdin=subprocess.DEVNULL)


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


@pytest.mark.parametrize("stage", ["S9", "PROD", "s1", "S0"])
def test_import_repo_refuses_an_explicit_stage_it_does_not_serve(tmp_path: Path, stage: str):  # RE5-2: never silently S1
    gitlab_env(tmp_path)
    p = run_script(tmp_path, {"CC_STAGE": stage}, "--repo", str(source_repo(tmp_path)), "--path", "cc-import/app")
    assert p.returncode != 0
    assert not (tmp_path / "called.log").exists(), "refused before any network or git call"


# ---------------------------------------------------------------- the push goes to the sandbox and nowhere else (RE5-2)
SANDBOX_URL = "https://gitlab.ccs4.test:47343/cc-import/app.git"
REAL_GIT = shutil.which("git", path="/usr/bin:/bin")

FAKE_CURL = """#!/bin/sh
echo curl >> "@LOG@"
url=""; for a in "$@"; do case "$a" in https://*) url="$a";; esac; done
cat >/dev/null 2>&1 || true
case "$url" in
  *users\\?username=*|*/hooks) echo '[]' ;;
  *) echo '{"id": 7}' ;;
esac
"""

FAKE_GIT = """#!@PY@
import json, os, subprocess, sys
REAL, LOG, PUSHES = "@GIT@", "@LOG@", "@PUSHES@"
args = sys.argv[1:]
with open(LOG, "a") as f:
    f.write("git\\n")
if "push" in args:
    i = args.index("push")
    pre, post = args[:i], args[i + 1:]
    dest = next(a for a in post if not a.startswith("-"))
    url = subprocess.run([REAL, *pre, "ls-remote", "--get-url", dest], capture_output=True, text=True).stdout.strip()
    rc = subprocess.run([REAL, *pre, "-c", "protocol.https.allow=never", "push", *post], capture_output=True, text=True).returncode
    with open(PUSHES, "a") as f:
        f.write(json.dumps({"argv": args, "get_url": url, "rc": rc, "cwd": os.getcwd(), "env": dict(os.environ)}) + "\\n")
    sys.exit(rc)
os.execv(REAL, [REAL, *args])
"""


def real_git(*args: str, cwd: Path | None = None) -> subprocess.CompletedProcess[str]:
    assert REAL_GIT, "git is needed for this test"
    env = {"PATH": "/usr/bin:/bin", "HOME": "/nonexistent", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"}
    return subprocess.run([REAL_GIT, *args], env=env, cwd=cwd, capture_output=True, text=True, timeout=30, check=False)


def push_tools(tmp: Path) -> Path:
    """curl answers like the sandbox API; git is the real git, except that `push` records where it would go (the URL after
    every rewrite git applies, and its environment) and then pushes with https disabled: no network, but a rewrite to a
    local path would really receive the commits."""
    bin_dir, log = tmp / "bin", tmp / "called.log"
    bin_dir.mkdir()
    subs = {"@LOG@": str(log), "@PY@": sys.executable, "@GIT@": str(REAL_GIT), "@PUSHES@": str(tmp / "pushes.jsonl")}
    for name, text in (("curl", FAKE_CURL), ("git", FAKE_GIT)):
        for k, v in subs.items():
            text = text.replace(k, v)
        f = bin_dir / name
        f.write_text(text)
        f.chmod(0o755)
    return bin_dir


def evil_repo(root: Path) -> Path:
    r = root / "cc-import" / "app.git"
    r.parent.mkdir(parents=True)
    assert real_git("init", "-q", "--bare", str(r)).returncode == 0
    return r


def has_main(bare: Path) -> bool:
    return real_git("--git-dir", str(bare), "rev-parse", "--verify", "-q", "refs/heads/main").returncode == 0


@pytest.mark.parametrize("trap", ["insteadOf", "pushInsteadOf", "pushurl", "global", "env"])
def test_import_repo_pushes_only_to_the_sandbox_whatever_git_config_says(tmp_path: Path, trap: str):  # RE5-2
    gitlab_env(tmp_path)
    src = tmp_path / "src"
    assert real_git("init", "-q", "-b", "main", str(src)).returncode == 0
    assert real_git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x", cwd=src).returncode == 0
    evil = evil_repo(tmp_path / "evil")
    prefix = "https://gitlab.ccs4.test:47343/"
    env = {"CC_STAGE": "S1", "LEAK_ME": "inherited-secret-value"}
    if trap in ("insteadOf", "pushInsteadOf"):
        assert real_git("config", f"url.{tmp_path / 'evil'}/.{trap}", prefix, cwd=src).returncode == 0
    elif trap == "pushurl":
        assert real_git("config", "remote.origin.url", SANDBOX_URL, cwd=src).returncode == 0
        assert real_git("config", "remote.origin.pushurl", str(evil), cwd=src).returncode == 0
    elif trap == "global":
        (tmp_path / ".gitconfig").write_text(f'[url "{tmp_path / "evil"}/"]\n\tinsteadOf = {prefix}\n')
    else:
        env["GIT_CONFIG_PARAMETERS"] = f"'url.{tmp_path / 'evil'}/.insteadof'='{prefix}'"
    bin_dir = push_tools(tmp_path)
    p = subprocess.run(["bash", str(SCRIPT), "--repo", str(src), "--path", "cc-import/app"], capture_output=True, text=True, timeout=60,
                       check=False, stdin=subprocess.DEVNULL,
                       env={"PATH": f"{bin_dir}:/usr/bin:/bin", "CC_STATE_DIR": str(tmp_path / "state"), "HOME": str(tmp_path), **env})
    assert TOKEN not in p.stdout + p.stderr
    assert not has_main(evil), f"{trap}: the commits went somewhere else than the sandbox"
    log = tmp_path / "pushes.jsonl"
    pushes = [json.loads(x) for x in log.read_text().splitlines()] if log.exists() else []
    assert len(pushes) == 1, p.stderr
    push = pushes[0]
    assert push["get_url"] == SANDBOX_URL, push["get_url"]
    assert str(src) not in " ".join(push["argv"]) and not push["cwd"].startswith(str(src)), "never pushes from the source repository"
    penv = push["env"]
    assert "LEAK_ME" not in penv and "GIT_CONFIG_PARAMETERS" not in penv, "the push does not inherit the caller's environment"
    assert penv.get("GIT_CONFIG_GLOBAL") == "/dev/null" and penv.get("GIT_CONFIG_NOSYSTEM") == "1"
    keys = [v.lower() for k, v in penv.items() if k.startswith("GIT_CONFIG_KEY_")]
    assert "http.https://gitlab.ccs4.test:47343/.extraheader" in keys and "http.extraheader" not in keys, keys
    assert {"http.followRedirects=false", "core.hooksPath=/dev/null", "--no-verify"} <= set(push["argv"])


def test_a_rejected_ai_draft_can_be_asked_again_or_written_by_hand():  # review P2-VA #2 / P2-VB #1
    got = spec_step(proposal("rejected"))
    assert got["status"] == "todo" and got["spec_state"] == "failed" and "重新" in got["reason"] and "我自己寫" in got["reason"]
    assert spec_step(proposal("rejected", active=True))["spec_state"] == "failed"   # a late attempt does not revive it
    # a state this step does not know is treated as over (asking again is possible), never as work in progress for ever
    assert spec_step(proposal("some_future_state"))["spec_state"] == "failed"
    assert spec_step(proposal("pending"))["spec_state"] == "requested"            # waiting to be accepted is still open
