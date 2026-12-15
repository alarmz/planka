"""B0-006 契約及門禁 baseline (FR-B0-006): valid contracts pass; invalid payloads rejected; OpenAPI valid & frozen paths present."""
import json
from pathlib import Path

import pytest
import yaml
from cc_evidence import manifest as mf
from jsonschema import Draft202012Validator
from openapi_spec_validator import validate
from openapi_spec_validator.readers import read_from_filename

ROOT = Path(__file__).resolve().parents[2] / "contracts"
SCHEMAS = sorted((ROOT / "schemas").glob("*.json"))
VALID = sorted((ROOT / "fixtures" / "valid").glob("*.json"))
INVALID = sorted((ROOT / "fixtures" / "invalid").glob("*.json"))


def _schema_for(fixture: Path) -> str:
    return fixture.name.split(".")[0] + ".schema.json"


@pytest.mark.parametrize("schema", SCHEMAS, ids=lambda p: p.name)
def test_schema_is_valid_draft_2020_12(schema):
    Draft202012Validator.check_schema(json.loads(schema.read_text()))


@pytest.mark.parametrize("fixture", VALID, ids=lambda p: p.name)
def test_valid_fixture_accepted(fixture):
    assert mf.schema_errors(json.loads(fixture.read_text()), _schema_for(fixture)) == []


@pytest.mark.parametrize("fixture", INVALID, ids=lambda p: p.name)
def test_invalid_fixture_rejected(fixture):
    assert mf.schema_errors(json.loads(fixture.read_text()), _schema_for(fixture)) != []


def test_every_schema_has_valid_and_invalid_fixture():
    covered_valid = {_schema_for(f) for f in VALID}
    covered_invalid = {_schema_for(f) for f in INVALID}
    exempt = {"common.schema.json", "evidence-manifest.schema.json", "test-registry.schema.json"}  # exercised in unit/registry tests
    for s in SCHEMAS:
        if s.name in exempt:
            continue
        assert s.name in covered_valid and s.name in covered_invalid, s.name


SPEC_41_PATHS = [
    ("get", "/projects"), ("get", "/dashboard"), ("post", "/projects/{projectId}/specs"), ("post", "/specs/{specId}/revisions"),
    ("post", "/spec-revisions/{revisionId}/approve"), ("post", "/spec-revisions/{revisionId}/materialize"),
    ("get", "/projects/{projectId}/tasks"), ("post", "/projects/{projectId}/tasks"), ("get", "/tasks/{taskId}"),
    ("post", "/tasks/{taskId}/commands"), ("put", "/tasks/{taskId}/dependencies"), ("get", "/projects/{projectId}/graph"),
    ("get", "/agents"), ("post", "/agents/{agentId}/commands"), ("post", "/runner/claim"), ("post", "/attempts/{attemptId}/heartbeat"),
    ("post", "/attempts/{attemptId}/events"), ("post", "/attempts/{attemptId}/finish"), ("post", "/approvals/{approvalId}/decision"),
    ("post", "/integrations/planka/webhook"), ("post", "/integrations/gitlab/webhook"), ("get", "/test-cases"), ("get", "/test-runs"),
    ("post", "/test-runs"), ("get", "/test-runs/{runId}/evidence"), ("get", "/evidence/{evidenceId}/content"), ("get", "/events"),
    ("get", "/health/live"), ("get", "/health/ready"), ("get", "/metrics"),
]


def test_openapi_document_is_valid():
    spec, base_uri = read_from_filename(str(ROOT / "openapi" / "engine-v1.yaml"))
    validate(spec, base_uri=base_uri)


def test_openapi_covers_spec_4_1():
    doc = yaml.safe_load((ROOT / "openapi" / "engine-v1.yaml").read_text())
    missing = [f"{m.upper()} {p}" for m, p in SPEC_41_PATHS if m not in doc["paths"].get(p, {})]
    assert missing == []


def test_mutating_commands_require_idempotency_key():
    doc = yaml.safe_load((ROOT / "openapi" / "engine-v1.yaml").read_text())
    must = [("post", "/tasks/{taskId}/commands"), ("put", "/tasks/{taskId}/dependencies"), ("post", "/spec-revisions/{revisionId}/materialize"),
            ("post", "/approvals/{approvalId}/decision"), ("post", "/attempts/{attemptId}/finish"), ("post", "/test-runs")]
    for m, p in must:
        refs = [x.get("$ref") for x in doc["paths"][p][m].get("parameters", [])]
        assert "#/components/parameters/IdempotencyKey" in refs, f"{m} {p}"


def test_test_run_request_has_no_free_form_command():
    doc = yaml.safe_load((ROOT / "openapi" / "engine-v1.yaml").read_text())
    req = doc["components"]["schemas"]["TestRunRequest"]
    assert req["additionalProperties"] is False and "command" not in req["properties"]


def test_gate_does_not_pass_invalid_manifest(tmp_path):
    """Gate must not wave through a manifest that violates the contract (B0-006 'gate 不誤放行')."""
    from cc_evidence.gate import GateInputs, evaluate
    run = tmp_path / "r"
    run.mkdir()
    (run / "manifest.json").write_text(json.dumps({"schema_version": 1, "candidate_sha": "c" * 40, "results": [
        {"case_id": "B0-006", "status": "PASS"}]}))
    g = evaluate(GateInputs(stage="S0", candidate_sha="c" * 40, run_dirs=[run], key=b"k",
                            catalog=[{"case_id": "B0-006", "stage": "S0", "mode": "terminal", "required": True, "profile": "fake"}],
                            registry={"B0-006": "tests/contract/test_contracts.py"},
                            review={"review_id": "r", "author": "a", "reviewer": "b", "candidate_sha": "c" * 40, "verdict": "approve"},
                            approvals={}))
    assert g["verdict"] == "NO-GO" and g["evidence_errors"]


def test_openapi_has_no_null_keys_from_unquoted_commas():
    """Regression (red-contract-20261211T085259Z): an unquoted comma inside a YAML flow map silently turns prose into null keys."""
    doc = yaml.safe_load((ROOT / "openapi" / "engine-v1.yaml").read_text())
    bad: list[str] = []

    def walk(o, p=""):
        if isinstance(o, dict):
            for k, v in o.items():
                if v is None:
                    bad.append(f"{p}/{k}")
                walk(v, f"{p}/{k}")
        elif isinstance(o, list):
            for i, v in enumerate(o):
                walk(v, f"{p}[{i}]")

    walk(doc)
    assert bad == []
