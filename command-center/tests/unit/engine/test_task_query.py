"""PM-1 registered endpoint with a stand-in for the database."""
import json
from contextlib import nullcontext
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import MagicMock
from uuid import uuid4

import jsonschema
import pytest
import yaml
from cc_engine.api import app, pm_tasks
from cc_engine.config import Settings
from cc_engine.domain.errors import ApiError
from fastapi import Request
from referencing import Registry, Resource


@pytest.fixture
def client(monkeypatch):
    conn = MagicMock()
    monkeypatch.setattr(pm_tasks, "tx", lambda dsn: nullcontext(conn))
    api = app.create_app(Settings("", "", "", "", background=False))
    route = next(r for r in api.routes if r.path == "/api/v1/tasks" and "GET" in r.methods)
    return route.endpoint, conn


def test_anonymous(client):  # PM1-R9
    with pytest.raises(ApiError) as exc:
        client[0](Request({"type": "http", "headers": []}))
    assert exc.value.status == 401


@pytest.mark.parametrize("params", [
    {"state": ["READY", "unknown"]}, {"priority": ["9"]}, {"limit": "0"}, {"limit": "201"},
    {"cursor": "broken"}, {"q": "字" * 101}, {"q": ""}, {"sort": "--state"}, {"group_by": "unknown"},
    {"agent_id": ["bad"]}, {"milestone_id": ["bad"]}, {"project_id": ["none"]},
])
def test_invalid(client, params):  # PM1-R8
    with pytest.raises(ApiError) as exc:
        client[0](Request({"type": "http", "headers": [(b"cookie", f"{app.COOKIE}=test".encode())]}), **params)
    assert exc.value.status == 400
    assert next(iter(params)) in exc.value.message


def task():
    now = datetime.now(UTC)
    return dict(id=uuid4(), project_id=uuid4(), project_name="A", state="READY", priority=2, version=1, planka_card_id=None,
                requirement_ids=[], approval_id=None, release_policy="manual", title="Example", capability="dev", created_at=now,
                updated_at=now, pinned_agent=None, retry_budget=3, inactivity_s=600, total_s=5400, wait_reason=None, not_before=None,
                agent_id=None, agent_unix_user=None, milestone_id=None)


def query(client, summary, rows, **params):
    endpoint, conn = client
    conn.execute.return_value.fetchall.side_effect = [summary, rows]
    return endpoint(Request({"type": "http", "headers": [(b"cookie", f"{app.COOKIE}=test".encode())]}), **params)


def test_empty(client):  # PM1-R10 empty response shape
    assert query(client, [{"count": 0}], [], project_id=[str(uuid4())]) == {"items": [], "total": 0, "next_cursor": None}


def test_schema(client):  # PM1-R10 response shape and cursor
    rows = [task(), task()]
    body = query(client, [{"key": "READY", "label": "READY", "count": 2}], rows[:1], group_by="state", limit="1")
    root = Path(__file__).resolve().parents[3] / "contracts"
    spec = yaml.safe_load((root / "openapi/engine-v1.yaml").read_text())
    schema = spec["paths"]["/tasks"]["get"]["responses"]["200"]["content"]["application/json"]["schema"]
    common = Resource.from_contents(json.loads((root / "schemas/common.schema.json").read_text()))
    registry = Registry().with_resource("../schemas/common.schema.json", common)
    jsonschema.Draft202012Validator({**schema, "components": spec["components"]}, registry=registry).validate(body)
    assert body["groups"] == [{"key": "READY", "label": "可派工", "count": 2}]
    assert body["total"] == 2
    assert body["next_cursor"]
    assert len(body["items"]) == 1
    item = body["items"][0]
    assert item["project_name"] == "A"
    for key in ("agent_id", "agent_unix_user", "milestone_id", "open_question_id", "pinned_agent_unix_user"):
        assert item[key] is None
    last = query(client, [{"count": 2}], rows[1:], cursor=body["next_cursor"], limit="1")
    assert last["next_cursor"] is None
    assert last["items"][0]["id"] == str(rows[1]["id"])


def test_state_group_order_and_agent_fields(client):  # PM1-R7 group order, PM1-R10 serialization
    row = task()
    row.update(agent_id=uuid4(), agent_unix_user="runner", state="RUNNING")
    groups = [{"key": key, "label": key, "count": 1} for key in ("RUNNING", "DONE", "READY")]
    body = query(client, groups, [row], state=["RUNNING", "DONE", "READY"], sort="-state",
                 agent_id=[str(row["agent_id"]), "none"], priority=["2"], q="example", group_by="state", limit="1")
    assert [g["key"] for g in body["groups"]] == ["READY", "RUNNING", "DONE"]
    assert body["items"][0]["agent_id"] == str(row["agent_id"])
    assert body["items"][0]["agent_unix_user"] == "runner"


def test_default_sort(client, monkeypatch):  # FIX-W1 PM1-R5 route default only
    page = MagicMock(return_value={"items": [], "total": 0, "next_cursor": None})
    monkeypatch.setattr(pm_tasks.task_query, "page", page)
    query(client, [], [])
    assert page.call_args.args[2] == "-updated_at"
