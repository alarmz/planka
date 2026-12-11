"""Unit tests for the Engine's pure building blocks (W1/W2/W4): digests, projection mapping, request validation,
password/session helpers, rate limiting, runner envelope shape, error mapping. DB-backed behavior is covered by
the C1 terminal/E2E cases against the real stack."""
from __future__ import annotations

import json
import uuid
from pathlib import Path

import pytest
from cc_engine import auth
from cc_engine.adapters.planka.sync import projected_list
from cc_engine.api.app import _key, _shape, _uuid
from cc_engine.domain import runner_gateway, service, state_machine
from cc_engine.domain.canonical import canonical_json, sha256_hex
from cc_engine.domain.errors import ApiError
from cc_evidence import manifest as mf

ROOT = Path(__file__).resolve().parents[3]
CAPTURED = sorted((ROOT / "tests/fixtures/planka_webhooks/captured").glob("*.json"))


# ---------------------------------------------------------------- canonical JSON / dedup key (ADR-0010 §4)
def test_canonical_json_is_key_order_and_whitespace_independent():
    a = {"b": [1, {"y": 2, "x": "台北"}], "a": None}
    b = json.loads('{ "a" : null,\n "b": [1, {"x": "台北", "y": 2}] }')
    assert canonical_json(a) == canonical_json(b) == '{"a":null,"b":[1,{"x":"台北","y":2}]}'
    assert sha256_hex(a) == sha256_hex(b)


def test_dedup_key_differs_for_any_semantic_change():
    body = json.loads(CAPTURED[0].read_text())["body"]
    changed = json.loads(json.dumps(body))
    changed["event"] = changed["event"] + "X"
    assert sha256_hex(body) != sha256_hex(changed)


def test_dedup_key_is_stable_for_a_real_captured_delivery():
    raw = CAPTURED[-1].read_text()
    assert sha256_hex(json.loads(raw)["body"]) == sha256_hex(json.loads(json.dumps(json.loads(raw)))["body"])


# ---------------------------------------------------------------- projection (ADR-0010 §3 step 6)
@pytest.mark.parametrize("state", sorted(state_machine.STATES))
def test_every_state_has_exactly_one_projected_list(state):
    assert projected_list(state) in {"backlog", "ready", "running", "review", "done"}


def test_only_done_projects_to_done_list():
    assert [s for s in state_machine.STATES if projected_list(s) == "done"] == ["DONE"]


def test_projection_matches_the_e2e_kit_table():
    expect = {"DRAFT": "backlog", "WAIT_APPROVAL": "backlog", "HOLD": "backlog", "BLOCKED": "backlog", "READY": "ready",
              "LEASED": "running", "RUNNING": "running", "CANCEL_REQUESTED": "running", "RECOVERY_PENDING": "running",
              "REVIEW_QUEUED": "review", "NEEDS_ATTENTION": "review", "DONE": "done"}
    assert {s: projected_list(s) for s in expect} == expect


# ---------------------------------------------------------------- request validation
def test_shape_accepts_required_and_optional_fields():
    assert _shape({"a": "x", "b": 1}, {"a": str}, {"b": int}) == {"a": "x", "b": 1}


@pytest.mark.parametrize("body", [[], "x", {"a": 1}, {}, {"a": "x", "zzz": 1}, {"a": "x", "b": True}])
def test_shape_rejects_bad_bodies_with_400(body):
    with pytest.raises(ApiError) as e:
        _shape(body, {"a": str}, {"b": int})
    assert e.value.status == 400 and e.value.code == "validation_failed"


@pytest.mark.parametrize("key", [None, "", "short", "x" * 129])
def test_idempotency_key_is_required_and_bounded(key):
    with pytest.raises(ApiError) as e:
        _key(key)
    assert e.value.status == 400


def test_invalid_uuid_path_is_404_not_500():
    with pytest.raises(ApiError) as e:
        _uuid("../etc/passwd", "task")
    assert e.value.status == 404
    assert _uuid(str(uuid.UUID(int=5)), "task") == str(uuid.UUID(int=5))


# ---------------------------------------------------------------- auth helpers
def test_password_hash_roundtrip_and_salted():
    h1, h2 = auth.hash_password("correct horse"), auth.hash_password("correct horse")
    assert h1 != h2 and "correct horse" not in h1
    assert auth.verify_password("correct horse", h1) and not auth.verify_password("wrong", h1)
    assert not auth.verify_password("x", "garbage")


def test_rate_limiter_blocks_after_limit_per_key():
    rl = auth.RateLimiter(limit=3, window_s=60)
    assert [rl.allow("u") for _ in range(4)] == [True, True, True, False]
    assert rl.allow("other")


# ---------------------------------------------------------------- runner envelope (SPEC §6.1: no credentials)
def test_envelope_matches_contract_and_carries_no_secret():
    tid, aid = str(uuid.uuid4()), str(uuid.uuid4())
    task = {"id": tid, "title": "t", "capability": "dev", "acceptance_policy": "s1-default", "requirement_ids": [], "priority": 2, "retry_budget": 3}
    env = runner_gateway.envelope({"task_id": tid, "attempt_id": aid, "epoch": 7}, task, {"capabilities": ["dev"]})
    assert mf.schema_errors(env, "runner-envelope.schema.json") == []
    text = json.dumps(env).lower().replace('"max_tokens"', "")  # contract budget field, not a credential
    assert not any(k in text for k in ("token", "password", "secret", "bearer"))


def test_task_digest_binds_the_approved_definition():
    t = {"id": "x", "title": "a", "capability": "dev", "acceptance_policy": "p", "requirement_ids": [], "priority": 2}
    assert service.task_digest(t) != service.task_digest({**t, "title": "b"})
    assert service.task_digest(t) == service.task_digest(dict(t))
