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


def ctx(i: int) -> dict:
    return {"attempt_id": "00000000-0000-4000-8000-000000000001", "epoch": 1, "seq": i, "raw_ref": f"raw:x:{i}", "at": "2026-12-12T00:00:00Z"}


def _run_env(scenario: str, dialect: str, env: dict[str, str]) -> list[str]:
    import os
    p = subprocess.run([sys.executable, str(FAKE), "--scenario", scenario, "--dialect", dialect], capture_output=True, text=True, timeout=30,
                       check=False, env={**os.environ, **env})
    return [ln for ln in p.stdout.splitlines() if ln.strip()]


@pytest.mark.parametrize("dialect", ["claude", "codex"])
@pytest.mark.parametrize("secs", ["45", "300"])
def test_429_error_carries_retry_after_seconds(dialect, secs):
    """ADR-0011 §7: the Engine's backoff must respect Retry-After, so the normalizer extracts it as a number."""
    errs = [e for e in (norm().normalize_line(dialect, ln, ctx(i)) for i, ln in enumerate(_run_env("rate_limit", dialect, {"CC_FAKE_RETRY_AFTER": secs})))
            if e["kind"] == "error"]
    assert errs and errs[0]["failure_class"] == "provider_429"
    assert errs[0]["data"]["retry_after_s"] == int(secs)
    validator().validate(errs[0])


@pytest.mark.parametrize("text", ["429 Too Many Requests", "rate_limit_error"])
def test_429_without_retry_after_has_no_invented_value(text):
    e = norm().normalize_line("claude", json.dumps({"type": "result", "subtype": "error_during_execution", "is_error": True, "result": text}), ctx(0))
    assert e["failure_class"] == "provider_429"
    assert "retry_after_s" not in e["data"]


@pytest.mark.parametrize("dialect", ["claude", "codex"])
def test_auth_error_canary_credential_is_redacted(dialect):
    """F2-009: a credential printed by the provider must not survive into event data."""
    canary = "sk-ant-api03-CANARYdeadbeefdeadbeef00"
    evs = [norm().normalize_line(dialect, ln, ctx(i)) for i, ln in enumerate(_run_env("auth", dialect, {"CC_FAKE_CANARY": canary}))]
    assert any(e.get("failure_class") == "auth_required" for e in evs)
    assert "CANARY" not in json.dumps(evs)
    assert all("CANARY" not in norm().redact(ln) for ln in _run_env("auth", dialect, {"CC_FAKE_CANARY": canary}))


# internal review R5 (SPEC §6.1/§11): secrets in the provider's own output formats
import pytest  # noqa: E402


@pytest.mark.parametrize("line", [
    '{"password": "hunter2-very-secret"}',
    '{"api_key":"abcd1234efgh5678"}',
    "GITLAB_TOKEN=abcdefgh12345678",
    "export DB_PASSWORD='s3cr3t-value-x'",
    "client_secret: zzzzyyyyxxxx1234",
])
def test_redact_hides_key_value_secrets(line):
    from cc_runner.normalize import redact
    out = redact(line)
    for v in ("hunter2-very-secret", "abcd1234efgh5678", "abcdefgh12345678", "s3cr3t-value-x", "zzzzyyyyxxxx1234"):
        assert v not in out, out


def test_redact_hides_pem_private_keys():
    from cc_runner.normalize import redact
    pem = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----"
    out = redact(f"key: {pem} done")
    assert "b3BlbnNzaC1rZXktdjEAAAAA" not in out and "done" in out


def test_redact_keeps_harmless_text():
    from cc_runner.normalize import redact
    assert redact("the token bucket is empty; password policy updated") == "the token bucket is empty; password policy updated"
    usage = '{"usage": {"input_tokens": 12, "output_tokens": 340, "cache_tokens": null}}'
    assert redact(usage) == usage
