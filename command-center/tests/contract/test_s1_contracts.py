"""S1 contract additions (ADR-0010): real Planka webhook fixtures, Engine API operations the C1 tests depend on."""
from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
import yaml
from cc_evidence import manifest as mf

ROOT = Path(__file__).resolve().parents[2]
CAPTURED = sorted((ROOT / "tests/fixtures/planka_webhooks/captured").glob("*.json"))
API = yaml.safe_load((ROOT / "contracts/openapi/engine-v1.yaml").read_text())


def test_captured_fixtures_exist_and_cover_card_lifecycle():
    events = {json.loads(f.read_text())["body"]["event"] for f in CAPTURED}
    assert {"cardCreate", "cardUpdate", "cardDelete", "commentCreate"} <= events, events


@pytest.mark.parametrize("fixture", CAPTURED, ids=lambda p: p.name)
def test_captured_body_matches_inbound_schema(fixture):
    assert mf.schema_errors(json.loads(fixture.read_text())["body"], "planka-webhook.schema.json") == []


@pytest.mark.parametrize("fixture", CAPTURED, ids=lambda p: p.name)
def test_captured_fixture_carries_no_secret(fixture):
    raw = fixture.read_text()
    rec = json.loads(raw)
    assert rec["headers"]["authorization"] == "Bearer <redacted>"
    assert "@" not in json.dumps(rec["body"].get("user", {})), "user email must be redacted"
    assert not re.search(r"(?i)(password|apikeyhash)\"\s*:\s*\"(?!<redacted>)[^\"]+", raw)


def test_planka_sends_no_delivery_id_so_dedup_must_use_body_digest():
    """Pins the Phase 0 fact behind ADR-0010 §4. If a future Planka adds an id header, revisit the dedup key via ADR."""
    for f in CAPTURED:
        rec = json.loads(f.read_text())
        assert not [h for h in rec["headers"] if re.search(r"(?i)(delivery|event)[-_]?id|signature|timestamp", h)], rec["headers"].keys()
        # prevData is present only on *Update events (undefined -> dropped by JSON.stringify on creates/deletes)
        assert {"event", "data", "user"} <= set(rec["body"]) <= {"event", "data", "prevData", "user"}
        assert ("prevData" in rec["body"]) == rec["body"]["event"].endswith("Update"), (f.name, sorted(rec["body"]))


def test_card_move_fixture_has_previous_and_new_list():
    moves = [json.loads(f.read_text())["body"] for f in CAPTURED if f.name.endswith("cardUpdate.json")]
    moved = [b for b in moves if b["prevData"]["item"]["listId"] != b["data"]["item"]["listId"]]
    assert len(moved) == 2, "fixture lifecycle moves the card Backlog->Ready and Ready->Done"


def _op(method: str, path: str) -> dict:
    return API["paths"][path][method]


@pytest.mark.parametrize(("method", "path"), [
    ("post", "/auth/login"), ("get", "/tasks/{taskId}/attempts"), ("get", "/tasks/{taskId}/test-runs"),
    ("get", "/approvals/{approvalId}"), ("get", "/sync/status"), ("get", "/test-runs/{runId}"),
])
def test_s1_operations_exist(method, path):
    assert _op(method, path)["operationId"]


def test_submit_command_and_hold_after_approval_are_in_contract():
    schemas = API["components"]["schemas"]
    assert "submit" in schemas["TaskCommand"]["properties"]["command"]["enum"]
    assert {"approval_id", "release_policy"} <= set(schemas["Task"]["properties"])
    assert "version" in schemas["Approval"]["required"]


def test_attempt_and_sync_status_shapes():
    s = API["components"]["schemas"]
    assert set(s["Attempt"]["properties"]["state"]["enum"]) >= {"leased", "running", "succeeded", "failed"}
    assert s["SyncStatus"]["properties"]["state"]["enum"] == ["live", "stale", "offline"]


def test_runner_endpoints_require_runner_identity_not_session():
    for path in ("/runner/claim", "/attempts/{attemptId}/heartbeat", "/attempts/{attemptId}/events", "/attempts/{attemptId}/finish"):
        assert _op("post", path)["security"] == [{"runnerIdentity": []}], path
