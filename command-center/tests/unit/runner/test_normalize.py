"""RED: cc_runner.normalize (W3, ADR-0010 §6). Feeds REAL output of the fake provider process through the normalizer;
every normalized event must validate against contracts/schemas/runner-event.schema.json."""
from __future__ import annotations

import json
import subprocess
import sys
import uuid
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

ROOT = Path(__file__).resolve().parents[3]
FAKE = ROOT / "tests/fixtures/fake_provider/fake_cli.py"
SCHEMAS = ROOT / "contracts/schemas"


def validator() -> Draft202012Validator:
    reg = Registry()
    for f in SCHEMAS.glob("*.json"):
        s = json.loads(f.read_text())
        reg = reg.with_resource(s["$id"], Resource.from_contents(s)).with_resource(f.name, Resource.from_contents(s))
    return Draft202012Validator(json.loads((SCHEMAS / "runner-event.schema.json").read_text()), registry=reg)


def lines(scenario: str, dialect: str) -> list[str]:
    p = subprocess.run([sys.executable, str(FAKE), "--scenario", scenario, "--dialect", dialect], capture_output=True, text=True, timeout=30, check=False)
    return [ln for ln in p.stdout.splitlines() if ln.strip()]


def norm():
    from cc_runner import normalize
    return normalize


def run_through(scenario: str, dialect: str) -> list[dict]:
    n, attempt = norm(), str(uuid.uuid4())
    return [n.normalize_line(dialect, ln, {"attempt_id": attempt, "epoch": 1, "seq": i, "raw_ref": f"raw:{attempt}:{i}",
                                            "at": "2026-12-11T00:00:00Z"}) for i, ln in enumerate(lines(scenario, dialect))]


DIALECTS = ["claude", "codex"]


@pytest.mark.parametrize("dialect", DIALECTS)
@pytest.mark.parametrize("scenario", ["success", "exit_error", "auth", "rate_limit", "malformed", "malformed_then_success", "unknown_event"])
def test_every_normalized_event_matches_contract(scenario, dialect):
    v = validator()
    evs = run_through(scenario, dialect)
    assert evs, "fixture produced no output"
    for e in evs:
        errs = [x.message for x in v.iter_errors(e)]
        assert not errs, (e, errs)


@pytest.mark.parametrize("dialect", DIALECTS)
def test_success_keeps_session_message_tool_and_never_emits_finished(dialect):
    kinds = [e["kind"] for e in run_through("success", dialect)]
    assert {"session", "message", "tool_start", "tool_end"} <= set(kinds) or {"started", "message", "tool_start", "tool_end"} <= set(kinds), kinds
    assert "finished" not in kinds, "model/provider text must never produce `finished`; only process exit does"


@pytest.mark.parametrize("dialect", DIALECTS)
def test_unknown_event_is_classified_and_kept(dialect):
    evs = run_through("unknown_event", dialect)
    unknown = [e for e in evs if e["kind"] == "unknown"]
    assert len(unknown) == 1 and unknown[0]["raw_ref"].startswith("raw:")
    assert any(e["kind"] == "message" for e in evs), "events after the unknown one must still be normalized"


@pytest.mark.parametrize("dialect", DIALECTS)
def test_malformed_lines_become_malformed_events(dialect):
    evs = run_through("malformed", dialect)
    assert [e["kind"] for e in evs].count("malformed") == 2
    assert not any(e["kind"] == "progress" and e.get("data", {}).get("result") == "success" for e in evs), "garbage must not look like success"


@pytest.mark.parametrize(("scenario", "klass"), [("auth", "auth_required"), ("rate_limit", "provider_429")])
@pytest.mark.parametrize("dialect", DIALECTS)
def test_provider_errors_are_classified(scenario, klass, dialect):
    errs = [e for e in run_through(scenario, dialect) if e["kind"] == "error"]
    assert errs and all(e.get("failure_class") == klass for e in errs), errs


def test_finish_event_comes_from_process_exit():
    n, attempt = norm(), str(uuid.uuid4())
    e = n.finish_event(2, {"attempt_id": attempt, "epoch": 3, "seq": 9, "raw_ref": "raw:x", "at": "2026-12-11T00:00:00Z"})
    assert e["kind"] == "finished" and e["data"]["exit_code"] == 2 and e["epoch"] == 3 and e["seq"] == 9
    assert not list(validator().iter_errors(e))


def test_secrets_in_provider_output_are_not_copied_into_event_data():
    n = norm()
    line = json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789"}]}})
    e = n.normalize_line("claude", line, {"attempt_id": str(uuid.uuid4()), "epoch": 1, "seq": 0, "raw_ref": "raw:x", "at": "2026-12-11T00:00:00Z"})
    assert "ghp_abcdefghijklmnopqrstuvwxyz0123456789" not in json.dumps(e)
