"""ADR-0019 §2.4: 測試連線 checks a repo target item by item; a failure names the reason; no secret in any result."""
from __future__ import annotations

import json
import ssl
from pathlib import Path
from typing import Any

import httpx
import pytest
from cc_engine.adapters import git_gitlab
from cc_engine.domain import repo_check

TOKEN = "glpat-SECRET-check-0123456789"  # noqa: S105 - synthetic
HOOK = "http://cc-engine-ccs1:8000/api/v1/integrations/gitlab/webhook"


def gitlab(**over: Any) -> dict[str, Any]:
    state: dict[str, Any] = {
        "user": {"id": 5, "username": "cc-broker"},
        "project": {"id": 42, "path_with_namespace": "team/app", "permissions": {"project_access": {"access_level": 40}, "group_access": None}},
        "protected": {"name": "main", "allow_force_push": False, "push_access_levels": [{"access_level": 40}]},
        "hooks": [{"id": 1, "url": HOOK, "pipeline_events": True}],
        "ci": {"file_name": ".gitlab-ci.yml"},
    }
    state.update(over)
    return state


def transport(state: dict[str, Any], seen: list[httpx.Request] | None = None) -> httpx.MockTransport:
    def handle(req: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(req)
        if state.get("tls"):
            raise httpx.ConnectError("[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed", request=req)
        if req.headers.get("PRIVATE-TOKEN") != TOKEN or state.get("bad_token"):
            return httpx.Response(401, json={"message": "401 Unauthorized"})
        p = req.url.path
        table = {"/api/v4/user": "user", "/api/v4/projects/42": "project", "/api/v4/projects/42/protected_branches/main": "protected",
                 "/api/v4/projects/42/hooks": "hooks", "/api/v4/projects/42/repository/files/.gitlab-ci.yml": "ci"}
        key = table.get(p)
        if key is None or state.get(key) is None:
            return httpx.Response(404, json={"message": "404 Not Found"})
        return httpx.Response(200, content=json.dumps(state[key]).encode(), headers={"content-type": "application/json"})
    return httpx.MockTransport(handle)


@pytest.fixture()
def cfg(tmp_path: Path) -> git_gitlab.GitLabConfig:
    ca = tmp_path / "ca.crt"
    ca.write_text("x")
    return git_gitlab.GitLabConfig(url="https://127.0.0.1:47343", project_id=42, project_path="team/app", token=TOKEN, ca_file=str(ca))


def run(cfg: git_gitlab.GitLabConfig, state: dict[str, Any], monkeypatch) -> dict[str, Any]:
    monkeypatch.setattr(git_gitlab.GitLabConfig, "ssl_context", lambda self: ssl.create_default_context())
    res = repo_check.check(cfg, transport(state))
    assert TOKEN not in json.dumps(res)
    return res


def status(res: dict[str, Any]) -> dict[str, str]:
    return {c["name"]: c["status"] for c in res["checks"]}


def test_all_green(cfg, monkeypatch):
    res = run(cfg, gitlab(), monkeypatch)
    assert res["ok"] is True
    assert status(res) == {"tls": "pass", "token": "pass", "project": "pass", "permission": "pass", "main_protected": "pass",
                           "webhook": "pass", "ci": "pass"}
    assert "cc-broker" in json.dumps(res)


def test_tls_failure_stops_early(cfg, monkeypatch):
    res = run(cfg, gitlab(tls=True), monkeypatch)
    assert res["ok"] is False
    assert status(res)["tls"] == "fail"
    assert all(s == "skipped" for n, s in status(res).items() if n != "tls")


def test_bad_token(cfg, monkeypatch):
    res = run(cfg, gitlab(bad_token=True), monkeypatch)
    st = status(res)
    assert (st["tls"], st["token"], res["ok"]) == ("pass", "fail", False)

def test_project_missing_or_path_mismatch(cfg, monkeypatch):
    assert status(run(cfg, gitlab(project=None), monkeypatch))["project"] == "fail"
    other = gitlab()["project"] | {"path_with_namespace": "other/app"}
    res = run(cfg, gitlab(project=other), monkeypatch)
    assert status(res)["project"] == "fail" and "other/app" in json.dumps(res)


def test_broker_needs_maintainer(cfg, monkeypatch):
    low = gitlab()["project"] | {"permissions": {"project_access": {"access_level": 30}, "group_access": None}}
    assert status(run(cfg, gitlab(project=low), monkeypatch))["permission"] == "fail"
    via_group = gitlab()["project"] | {"permissions": {"project_access": None, "group_access": {"access_level": 50}}}
    assert status(run(cfg, gitlab(project=via_group), monkeypatch))["permission"] == "pass"


@pytest.mark.parametrize("protected", [None, {"name": "main", "allow_force_push": True, "push_access_levels": [{"access_level": 40}]},
                                       {"name": "main", "allow_force_push": False, "push_access_levels": [{"access_level": 30}]}])
def test_main_must_be_protected_without_force_push_or_developer_push(cfg, monkeypatch, protected):
    res = run(cfg, gitlab(protected=protected), monkeypatch)
    assert status(res)["main_protected"] == "fail" and res["ok"] is False


@pytest.mark.parametrize("hooks", [[], [{"id": 1, "url": HOOK, "pipeline_events": False}], [{"id": 2, "url": "http://elsewhere/x", "pipeline_events": True}]])
def test_webhook_with_pipeline_events_to_the_engine(cfg, monkeypatch, hooks):
    assert status(run(cfg, gitlab(hooks=hooks), monkeypatch))["webhook"] == "fail"


def test_ci_file_on_main(cfg, monkeypatch):
    res = run(cfg, gitlab(ci=None), monkeypatch)
    assert status(res)["ci"] == "fail" and res["ok"] is False


def test_checks_only_read(cfg, monkeypatch):
    seen: list[httpx.Request] = []
    monkeypatch.setattr(git_gitlab.GitLabConfig, "ssl_context", lambda self: ssl.create_default_context())
    repo_check.check(cfg, transport(gitlab(), seen))
    assert seen and {r.method for r in seen} == {"GET"}
