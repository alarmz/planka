"""Contract drift guard (ADR-0007): every /api/v1 route the Engine serves is an operation of contracts/openapi/engine-v1.yaml,
and error bodies produced by the real app (no DB needed for these paths) match error.schema.json."""
from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
import yaml
from cc_engine.api.app import create_app
from cc_engine.config import Settings
from cc_evidence import manifest as mf
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[2]
API = yaml.safe_load((ROOT / "contracts/openapi/engine-v1.yaml").read_text())
NO_DB = Settings(db_dsn="postgresql://nobody@127.0.0.1:9/none", planka_url="", planka_api_key="", webhook_token="t" * 32, background=False)


def norm(p: str) -> str:
    return re.sub(r"\{[^}]+\}", "{}", p)


def served() -> set[tuple[str, str]]:
    app = create_app(NO_DB)
    return {(m.lower(), norm(r.path.removeprefix("/api/v1"))) for r in app.routes if isinstance(r, APIRoute) and r.path.startswith("/api/v1/")
            for m in r.methods}


def test_every_served_route_is_in_the_contract():
    contract = {(m, norm(p)) for p, ops in API["paths"].items() for m in ops}
    extra = sorted(served() - contract)
    assert not extra, f"routes served but not in engine-v1.yaml: {extra}"


def test_s1_operations_are_served():
    need = {("post", "/auth/login"), ("get", "/projects/{}/tasks"), ("post", "/projects/{}/tasks"), ("get", "/tasks/{}"),
            ("get", "/tasks/{}/attempts"), ("get", "/tasks/{}/test-runs"), ("post", "/tasks/{}/commands"), ("get", "/approvals/{}"),
            ("post", "/approvals/{}/decision"), ("post", "/runner/claim"), ("post", "/attempts/{}/heartbeat"), ("post", "/attempts/{}/events"),
            ("post", "/attempts/{}/finish"), ("post", "/integrations/planka/webhook"), ("get", "/sync/status"), ("get", "/test-runs"),
            ("get", "/test-runs/{}"), ("get", "/test-runs/{}/evidence"), ("get", "/health/live"), ("get", "/health/ready")}
    assert need <= served(), sorted(need - served())


@pytest.fixture()
def client():
    return TestClient(create_app(NO_DB), raise_server_exceptions=False)


def _is_error(resp, status: int) -> None:
    assert resp.status_code == status, resp.text
    assert mf.schema_errors(resp.json(), "error.schema.json") == [], resp.json()
    assert resp.headers["x-correlation-id"] == resp.json()["correlation_id"]


@pytest.mark.parametrize("auth", [None, "Bearer wrong", "Basic dGVzdA=="])
def test_webhook_rejects_bad_credentials_with_contract_error(client, auth):
    _is_error(client.post("/api/v1/integrations/planka/webhook", content=b'{"event":"x","data":{}}',
                          headers={"Authorization": auth} if auth else {}), 401)


def test_webhook_rejects_non_json_and_wrong_shape(client):
    h = {"Authorization": "Bearer " + "t" * 32}
    _is_error(client.post("/api/v1/integrations/planka/webhook", content=b"not json", headers=h), 400)
    _is_error(client.post("/api/v1/integrations/planka/webhook", content=json.dumps([1]).encode(), headers=h), 400)


def test_command_without_idempotency_key_is_400_before_anything_runs(client):
    _is_error(client.post("/api/v1/tasks/00000000-0000-0000-0000-000000000000/commands", json={"command": "hold", "expected_version": 1}), 400)


@pytest.mark.parametrize("body", [{"username": "x"}, {"username": "x", "password": "y", "extra": 1}, ["x"], {"username": 1, "password": "y"}])
def test_login_body_validation(client, body):
    _is_error(client.post("/api/v1/auth/login", json=body), 400)


def test_unknown_api_path_is_contract_404(client):
    _is_error(client.get("/api/v1/definitely-not-a-route"), 404)
