"""Machine gate (SPEC §12): FAIL -> NO-GO; not run / prerequisites missing -> BLOCKED; only all-true -> GO."""
from cc_evidence.gate import REQUIRED_APPROVALS, GateInputs, evaluate
from conftest import CAND, KEY, OTHER

CATALOG = [
    {"case_id": "B0-001", "stage": "S0", "mode": "ui", "required": True, "profile": "fake"},
    {"case_id": "B0-004", "stage": "S0", "mode": "terminal", "required": True, "profile": "fake"},
    {"case_id": "C1-001", "stage": "S1", "mode": "ui", "required": True, "profile": "fake"},
]
REGISTRY = {"B0-001": "tests/e2e/baseline/B0-001.spec.ts", "B0-004": "tests/terminal/test_b0_004_doctor.py",
            "C1-001": "tests/e2e/core/C1-001.spec.ts"}
REVIEW = {"review_id": "r1", "author": "claude-ai01", "reviewer": "codex-ai01", "candidate_sha": CAND, "verdict": "approve"}
APPROVALS = {"license": True, "security_plan": True, "contracts_freeze": True, "independent_verifier": True}


def inputs(runs, **kw):
    base = dict(stage="S0", candidate_sha=CAND, catalog=CATALOG, registry=REGISTRY, run_dirs=runs, key=KEY,
                review=REVIEW, approvals=APPROVALS, author_identities={"claude-ai01"})
    base.update(kw)
    return GateInputs(**base)


def test_positive_control_go(make_run):
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")})
    g = evaluate(inputs([run]))
    assert g["verdict"] == "GO", g
    assert g["missing_case_ids"] == [] and g["failed_case_ids"] == []


def test_failed_case_no_go(make_run):
    run = make_run({"B0-001": ("ui", "FAIL"), "B0-004": ("terminal", "PASS")})
    g = evaluate(inputs([run]))
    assert g["verdict"] == "NO-GO" and g["failed_case_ids"] == ["B0-001"]


def test_missing_mandatory_case_blocked(make_run):
    run = make_run({"B0-001": ("ui", "PASS")})
    g = evaluate(inputs([run]))
    assert g["verdict"] == "BLOCKED" and g["missing_case_ids"] == ["B0-004"]


def test_wrong_candidate_sha_does_not_count(make_run):
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")}, candidate=OTHER)
    g = evaluate(inputs([run]))
    assert g["verdict"] != "GO" and set(g["missing_case_ids"]) == {"B0-001", "B0-004"}


def test_skipped_is_not_pass(make_run):
    run = make_run({"B0-001": ("ui", "SKIPPED"), "B0-004": ("terminal", "PASS")})
    assert evaluate(inputs([run]))["verdict"] != "GO"


def test_flaky_blocks(make_run):
    r1 = make_run({"B0-001": ("ui", "FAIL"), "B0-004": ("terminal", "PASS")})
    r2 = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")})
    g = evaluate(inputs([r1, r2]))
    assert g["verdict"] == "NO-GO" and "B0-001" in g["failed_case_ids"]
    assert any(c["name"] == "flaky:B0-001" and c["status"] == "fail" for c in g["checks"])


def test_fake_signature_no_go(make_run):
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")}, sign=False)
    g = evaluate(inputs([run]))
    assert g["verdict"] == "NO-GO" and g["evidence_errors"]


def test_missing_evidence_no_go(make_run):
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")}, drop=("B0-001", "trace"))
    g = evaluate(inputs([run]))
    assert g["verdict"] == "NO-GO" and any("trace" in e for e in g["evidence_errors"])


def test_self_review_no_go(make_run):
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")})
    g = evaluate(inputs([run], review={**REVIEW, "reviewer": "claude-ai01"}))
    assert g["verdict"] == "NO-GO"


def test_missing_review_blocked(make_run):
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")})
    assert evaluate(inputs([run], review=None))["verdict"] == "BLOCKED"


def test_review_for_other_sha_blocked(make_run):
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")})
    assert evaluate(inputs([run], review={**REVIEW, "candidate_sha": OTHER}))["verdict"] != "GO"


def test_missing_approval_blocked(make_run):
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")})
    assert evaluate(inputs([run], approvals={"security": True, "license": False}))["verdict"] == "BLOCKED"


def test_unregistered_case_blocked(make_run):
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")})
    reg = {k: v for k, v in REGISTRY.items() if k != "B0-004"}
    assert evaluate(inputs([run], registry=reg))["verdict"] != "GO"


def test_later_stage_requires_prior_stage_regression(make_run):
    run = make_run({"C1-001": ("ui", "PASS")}, stage="S1")
    g = evaluate(inputs([run], stage="S1"))
    assert g["verdict"] == "BLOCKED" and set(g["missing_case_ids"]) == {"B0-001", "B0-004"}


def test_fail_beats_blocked(make_run):
    run = make_run({"B0-001": ("ui", "FAIL")})
    assert evaluate(inputs([run]))["verdict"] == "NO-GO"


def test_output_matches_schema(make_run):
    import json
    from pathlib import Path

    import jsonschema
    from referencing import Registry, Resource

    root = Path(__file__).resolve().parents[2] / "contracts" / "schemas"
    reg = Registry()
    for p in root.glob("*.json"):
        s = json.loads(p.read_text())
        reg = reg.with_resource(s["$id"], Resource.from_contents(s))
        reg = reg.with_resource(p.name, Resource.from_contents(s))
    schema = json.loads((root / "gate-result.schema.json").read_text())
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")})
    jsonschema.Draft202012Validator(schema, registry=reg, format_checker=jsonschema.FormatChecker()).validate(evaluate(inputs([run])))


def test_unreadable_manifest_is_evidence_error(make_run, tmp_path):
    bad = tmp_path / "bad-run"
    bad.mkdir()
    (bad / "manifest.json").write_text("{")
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")})
    g = evaluate(inputs([run, bad]))
    assert g["verdict"] == "NO-GO" and any("unreadable" in e for e in g["evidence_errors"])


def test_fake_profile_cannot_satisfy_live_case(make_run):
    cat = [*CATALOG[:1], {**CATALOG[1], "profile": "live"}]
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")})
    g = evaluate(inputs([run], catalog=cat))
    assert g["verdict"] == "NO-GO" and any(c["name"] == "profile:B0-004" for c in g["checks"])


def test_changes_requested_review_no_go(make_run):
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")})
    assert evaluate(inputs([run], review={**REVIEW, "verdict": "changes_requested"}))["verdict"] == "NO-GO"


def test_blocked_status_is_not_pass(make_run):
    run = make_run({"B0-001": ("ui", "BLOCKED"), "B0-004": ("terminal", "PASS")})
    g = evaluate(inputs([run]))
    assert g["verdict"] == "BLOCKED" and "B0-001" in g["missing_case_ids"]


def test_ui_case_with_only_terminal_evidence_is_blocked(make_run):
    """A UI case verified only through a terminal journey still needs one passing run with real UI evidence (SPEC §3.5)."""
    run = make_run({"B0-001": ("terminal", "PASS"), "B0-004": ("terminal", "PASS")})
    g = evaluate(inputs([run]))
    assert g["verdict"] == "BLOCKED" and any(c["name"] == "ui-evidence:B0-001" and c["status"] == "blocked" for c in g["checks"])


def test_ui_case_with_ui_run_plus_terminal_journey_go(make_run):
    ui = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")})
    term = make_run({"B0-001": ("terminal", "PASS")})
    assert evaluate(inputs([ui, term]))["verdict"] == "GO"


def test_required_approvals_missing_entirely_is_blocked(make_run):
    """Regression: an absent approvals file must not silently drop required approval checks."""
    run = make_run({"B0-001": ("ui", "PASS"), "B0-004": ("terminal", "PASS")})
    g = evaluate(inputs([run], approvals={}))
    assert g["verdict"] == "BLOCKED"
    assert {c["name"] for c in g["checks"] if c["status"] == "blocked"} >= {f"approval:{a}" for a in REQUIRED_APPROVALS["S0"]}
