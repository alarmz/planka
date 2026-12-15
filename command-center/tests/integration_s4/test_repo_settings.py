"""ADR-0019 Repo 設定: connections / targets / 測試連線 / project binding over the real Engine API (ccs1 + ccs4).

Roles: the viewer user is made repo_admin (system configuration, no project authority); the owner user owns the projects.
No secret may appear in any response (the sandbox token and webhook secret are compared against every body)."""
from __future__ import annotations

import json
import uuid
from pathlib import Path
from typing import Any

import pytest
from cc_testkit.fleet import RunnerIdentity, ready_task, register
from cc_testkit.http import Client
from cc_testkit.stack import Stack, admin


@pytest.fixture(scope="module")
def st() -> Stack:
    s = Stack()
    admin("grant", "--username", s.env["CC_VIEWER_USERNAME"], "--role", "repo_admin")
    return s


def no_secret(body: Any, glenv: dict[str, str]) -> None:
    text = json.dumps(body)
    for k in ("CC_GITLAB_BROKER_TOKEN", "CC_GITLAB_WEBHOOK_TOKEN", "CC_GITLAB_ROOT_TOKEN"):
        if glenv.get(k):
            assert glenv[k] not in text, f"{k} leaked"


def sandbox(c: Client) -> dict[str, Any]:
    r = c.get("/api/v1/repo-settings")
    assert r.status == 200, r.body
    conn = next(x for x in r.body["connections"] if x["name"] == "sandbox")
    return conn


def put_repo(c: Client, project: str, body: dict[str, Any]) -> Any:
    return c.req("PUT", f"/api/v1/projects/{project}/repository", body)


def test_me_reports_global_roles(st: Stack):
    assert "repo_admin" in st.engine_as("viewer").get("/api/v1/me").body["roles"]
    assert "repo_admin" not in st.engine_as("owner").get("/api/v1/me").body["roles"]


def test_only_repo_admin_sees_and_changes_repo_settings(st: Stack, uid: str):
    for who in ("owner", "operator"):
        c = st.engine_as(who)
        assert c.get("/api/v1/repo-settings").status == 403
        r = c.post("/api/v1/repo-connections", {"name": f"x{uid}", "base_url": "https://gitlab.ccs4.test", "secret_ref": "sandbox"})
        assert r.status == 403, r.body
    assert Client(st.engine_url).get("/api/v1/repo-settings").status == 401


def test_sandbox_connection_is_bootstrapped_with_secrets_present_and_never_shown(st: Stack, glenv: dict[str, str]):
    adm = st.engine_as("viewer")
    s = sandbox(adm)
    assert s["secrets"] == {"token": "present", "ca": "present", "webhook": "present"}
    boot = [t for t in s["targets"] if t["gitlab_project_id"] == int(glenv["CC_GITLAB_PROJECT_ID"])]
    assert len(boot) == 1 and boot[0]["project_path"] == "cc-sandbox/app", s["targets"]
    no_secret(adm.get("/api/v1/repo-settings").body, glenv)


def test_check_the_sandbox_target_all_green(st: Stack, glenv: dict[str, str]):
    adm = st.engine_as("viewer")
    t = sandbox(adm)["targets"][0]
    r = adm.post(f"/api/v1/repo-targets/{t['id']}/check", {})
    assert r.status == 200, r.body
    no_secret(r.body, glenv)
    assert r.body["ok"] is True, r.body
    assert {c["name"] for c in r.body["checks"]} >= {"secrets", "tls", "token", "project", "permission", "main_protected", "webhook", "ci"}
    again = [x for x in sandbox(adm)["targets"] if x["id"] == t["id"]][0]
    assert again["last_check"]["ok"] is True


def test_connection_validation(st: Stack, uid: str):
    adm = st.engine_as("viewer")
    bad = [{"name": "../x", "base_url": "https://gitlab.ccs4.test", "secret_ref": "a"},
           {"name": f"a{uid}", "base_url": "http://gitlab.ccs4.test", "secret_ref": "a"},
           {"name": f"a{uid}", "base_url": "https://evil.example", "secret_ref": "a"},
           {"name": f"a{uid}", "base_url": "https://gitlab.ccs4.test", "secret_ref": "../../etc"},
           {"name": f"a{uid}", "base_url": "https://gitlab.ccs4.test", "secret_ref": "a", "token": "nope"}]
    for b in bad:
        r = adm.post("/api/v1/repo-connections", b)
        assert r.status == 400, (b, r.status, r.body)
    assert adm.post("/api/v1/repo-connections", {"name": "sandbox", "base_url": "https://gitlab.ccs4.test", "secret_ref": "x"}).status == 409


def test_a_target_whose_secrets_are_missing_fails_its_check_and_cannot_be_bound(st: Stack, uid: str, glenv: dict[str, str]):
    adm, owner = st.engine_as("viewer"), st.engine_as("owner")
    c = adm.post("/api/v1/repo-connections", {"name": f"it-{uid}", "base_url": "https://gitlab.ccs4.test", "secret_ref": f"none-{uid}"})
    assert c.status == 201, c.body
    assert c.body["secrets"] == {"token": "missing", "ca": "missing", "webhook": "missing"}
    t = adm.post(f"/api/v1/repo-connections/{c.body['id']}/targets", {"gitlab_project_id": int(glenv["CC_GITLAB_PROJECT_ID"]),
                                                                    "project_path": "cc-sandbox/app"})
    assert t.status == 201, t.body
    chk = adm.post(f"/api/v1/repo-targets/{t.body['id']}/check", {})
    assert chk.status == 200 and chk.body["ok"] is False
    assert chk.body["checks"][0] == {"name": "secrets", "status": "fail", "detail": chk.body["checks"][0]["detail"]}
    project = st.seed_board(f"IT-R4-{uid}")["project_id"]
    admin("grant", "--username", st.env["CC_OWNER_USERNAME"], "--project-id", project, "--role", "owner")
    r = put_repo(owner, project, {"kind": "gitlab", "target_id": t.body["id"]})
    assert r.status == 409 and r.body["code"] == "target_not_checked", r.body


def test_owner_binds_and_the_binding_locks_once_work_starts(st: Stack, uid: str, tmp_path: Path):
    adm, owner, op = st.engine_as("viewer"), st.engine_as("owner"), st.engine_as("operator")
    tgt = sandbox(adm)["targets"][0]
    assert adm.post(f"/api/v1/repo-targets/{tgt['id']}/check", {}).body["ok"] is True
    project = st.seed_board(f"IT-R4b-{uid}")["project_id"]
    admin("grant", "--username", st.env["CC_OWNER_USERNAME"], "--project-id", project, "--role", "owner")
    admin("grant", "--username", st.env["CC_VIEWER_USERNAME"], "--project-id", project, "--role", "viewer")

    view = owner.get(f"/api/v1/projects/{project}/repository").body
    assert view["repo_binding"] is None and view["locked"] is False and view["can_change"] is True
    opts = owner.get("/api/v1/repo-targets").body["items"]
    assert any(o["id"] == tgt["id"] and o["check_ok"] for o in opts)

    # repo_admin without owner on the project: 403; no grant at all: 404; operator: 403
    assert put_repo(adm, project, {"kind": "gitlab", "target_id": tgt["id"]}).status == 403
    assert put_repo(st.engine_as("outsider"), project, {"kind": "gitlab", "target_id": tgt["id"]}).status == 404
    assert put_repo(op, project, {"kind": "local"}).status in (403, 404)

    r = put_repo(owner, project, {"kind": "gitlab", "target_id": tgt["id"]})
    assert r.status == 200, r.body
    v = owner.get(f"/api/v1/projects/{project}/repository").body
    assert v["repo_binding"] == "gitlab" and v["target"]["id"] == tgt["id"] and v["target"]["project_path"] == "cc-sandbox/app"
    assert adm.get(f"/api/v1/projects/{project}/repository").body["can_change"] is False

    assert put_repo(owner, project, {"kind": "local"}).status == 200
    a = register(tmp_path, "claude-ai01", [project])
    ready_task(op, project, f"R4 lock {uuid.uuid4().hex[:6]}")
    assert RunnerIdentity(st, a).claim() is not None
    locked = owner.get(f"/api/v1/projects/{project}/repository").body
    assert locked["locked"] is True and locked["can_change"] is False
    r = put_repo(owner, project, {"kind": "gitlab", "target_id": tgt["id"]})
    assert r.status == 409 and r.body["code"] == "binding_locked", r.body
