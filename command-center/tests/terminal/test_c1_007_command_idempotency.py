"""C1-007 命令去重與 version (FR-C1-007, owner W1, terminal; ADR-0010, SPEC §4).
Given 已有 task; When 重送相同 idempotency key；不同 payload；舊 version; Then 同結果、不同 payload 409、過期 version 409，無多餘事件。"""
from __future__ import annotations

import json
import uuid
from concurrent.futures import ThreadPoolExecutor

from cc_testkit.dbq import query
from cc_testkit.stack import ROOT, Stack, idem
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

SCHEMAS = ROOT / "contracts/schemas"


def error_validator() -> Draft202012Validator:
    reg = Registry()
    for f in SCHEMAS.glob("*.json"):
        s = json.loads(f.read_text())
        reg = reg.with_resource(s["$id"], Resource.from_contents(s)).with_resource(f.name, Resource.from_contents(s))
    return Draft202012Validator(json.loads((SCHEMAS / "error.schema.json").read_text()), registry=reg)


def events(task_id: str) -> int:
    return int(query("select count(*) n from engine.outbox where aggregate_id = %s", [task_id])[0]["n"])


def assert_error(record, c: str, name: str, resp, status: int, secrets: list[str]) -> None:
    errs = [e.message for e in error_validator().iter_errors(resp.body)] if isinstance(resp.body, dict) else ["not JSON"]
    assert record(c, f"{name}: HTTP {status}", resp.status == status, {"status": resp.status, "body": resp.body})
    assert record(c, f"{name}: error body matches error.schema (code/message/correlation_id)", not errs, errs)
    assert record(c, f"{name}: error leaks no secret", not any(s and s in json.dumps(resp.body) for s in secrets))


def new_task(st: Stack, op, project_id: str) -> dict:
    r = op.post(f"/api/v1/projects/{project_id}/tasks", {"title": f"C1-007 {uuid.uuid4().hex[:6]}", "capability": "dev", "acceptance_policy": "s1-default"},
                headers={"Idempotency-Key": idem()})
    assert r.status == 201, f"create HTTP {r.status} {r.body}"
    return dict(r.body)


def test_C1_007_same_key_same_payload_replays_same_result(record):
    c = "C1-007"
    st = Stack()
    seeded = st.seed_board(f"C1-007a-{uuid.uuid4().hex[:6]}")
    op = st.engine_as("operator")
    t = new_task(st, op, seeded["project_id"])
    key, body = idem(), {"command": "submit", "expected_version": t["version"]}
    first = op.post(f"/api/v1/tasks/{t['id']}/commands", body, headers={"Idempotency-Key": key})
    assert record(c, "first submit accepted", first.status == 200 and first.body["accepted"] is True, first.body)
    n_events, version = events(t["id"]), op.get(f"/api/v1/tasks/{t['id']}").body["version"]
    replays = [op.post(f"/api/v1/tasks/{t['id']}/commands", body, headers={"Idempotency-Key": key}) for _ in range(5)]
    assert record(c, "5 sequential replays return identical status and body", all(r.status == 200 and r.body == first.body for r in replays),
                  [(r.status, r.body) for r in replays])
    with ThreadPoolExecutor(8) as ex:
        par = list(ex.map(lambda _: op.post(f"/api/v1/tasks/{t['id']}/commands", body, headers={"Idempotency-Key": key}), range(8)))
    assert record(c, "8 concurrent replays return identical result", all(r.status == 200 and r.body == first.body for r in par),
                  [(r.status, r.body) for r in par])
    assert record(c, "replays emitted no extra events", events(t["id"]) == n_events, {"before": n_events, "after": events(t["id"])})
    assert record(c, "replays did not bump the task version", op.get(f"/api/v1/tasks/{t['id']}").body["version"] == version)
    stored = query("select count(*) n from engine.command_results where task_id = %s and idempotency_key = %s", [t["id"], key])[0]["n"]
    assert record(c, "exactly one stored command result for the key", stored == 1, stored)


def test_C1_007_same_key_different_payload_is_409(record):
    c = "C1-007"
    st = Stack()
    seeded = st.seed_board(f"C1-007b-{uuid.uuid4().hex[:6]}")
    op = st.engine_as("operator")
    t = new_task(st, op, seeded["project_id"])
    key = idem()
    ok = op.post(f"/api/v1/tasks/{t['id']}/commands", {"command": "submit", "expected_version": t["version"]}, headers={"Idempotency-Key": key})
    assert ok.status == 200
    n_events = events(t["id"])
    bad = op.post(f"/api/v1/tasks/{t['id']}/commands", {"command": "submit", "expected_version": t["version"], "reason": "different payload"},
                  headers={"Idempotency-Key": key})
    assert_error(record, c, "same key + different payload", bad, 409, [st.env.get("CC_OPERATOR_PASSWORD", ""), st.env.get("CC_WEBHOOK_TOKEN", "")])
    assert record(c, "conflict emitted no event", events(t["id"]) == n_events)


def test_C1_007_stale_version_is_409_and_invalid_transition_is_422(record):
    c = "C1-007"
    st = Stack()
    seeded = st.seed_board(f"C1-007c-{uuid.uuid4().hex[:6]}")
    op = st.engine_as("operator")
    t = new_task(st, op, seeded["project_id"])
    ok = op.post(f"/api/v1/tasks/{t['id']}/commands", {"command": "submit", "expected_version": t["version"]}, headers={"Idempotency-Key": idem()})
    assert ok.status == 200 and ok.body["version"] > t["version"]
    now = op.get(f"/api/v1/tasks/{t['id']}").body
    n_events = events(t["id"])
    stale = op.post(f"/api/v1/tasks/{t['id']}/commands", {"command": "hold", "expected_version": t["version"]}, headers={"Idempotency-Key": idem()})
    assert_error(record, c, "stale expected_version", stale, 409, [st.env.get("CC_OPERATOR_PASSWORD", "")])
    invalid = op.post(f"/api/v1/tasks/{t['id']}/commands", {"command": "submit", "expected_version": now["version"]}, headers={"Idempotency-Key": idem()})
    assert_error(record, c, "invalid transition (submit from WAIT_APPROVAL)", invalid, 422, [st.env.get("CC_OPERATOR_PASSWORD", "")])
    after = op.get(f"/api/v1/tasks/{t['id']}").body
    assert record(c, "rejected commands changed nothing", after["state"] == now["state"] and after["version"] == now["version"] and events(t["id"]) == n_events,
                  {"before": now, "after": after})
    missing = op.post(f"/api/v1/tasks/{t['id']}/commands", {"command": "hold", "expected_version": now["version"]})
    assert record(c, "command without Idempotency-Key is rejected (4xx), not executed", 400 <= missing.status < 500 and events(t["id"]) == n_events,
                  missing.status)


