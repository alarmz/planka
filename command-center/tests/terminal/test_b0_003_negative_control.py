"""B0-003 證據正反控制 (FR-B0-003) — negative half, orchestrated as a terminal journey.
Runs the deliberately failing UI control as its OWN run (new run ID, separate bucket), then asserts:
it really FAILED, its evidence is complete and readable (video decodable), and the gate rejects it.
The positive half is tests/e2e/controls/B0-003-positive.spec.ts in the normal UI run."""
import json
import os
from pathlib import Path

from cc_evidence import gate
from cc_evidence.cli import catalog, registry, verifier_key
from cc_evidence.verify import verify_run
from conftest import run


def test_B0_003_negative_control_fails_and_gate_rejects(record):
    c = "B0-003"
    env = {**os.environ, "STAGE": os.environ.get("STAGE", "S0"), "CASES": "B0-003"}
    env.pop("RUN_ID", None)
    p = run(["bash", "scripts/run-suite.sh", "negative"], env=env, timeout=600)
    run_dir = Path(next(line.split("=", 1)[1] for line in p.stdout.splitlines() if line.startswith("RUN_DIR=")))
    record(c, "negative run dir", True, str(run_dir))
    assert record(c, "negative-control runner exit is non-zero (real failure)", p.returncode != 0, p.returncode)
    m = json.loads((run_dir / "manifest.json").read_text())
    st = {r["case_id"]: r["status"] for r in m["results"]}
    assert record(c, "negative-control manifest status FAIL", st.get("B0-003") == "FAIL" and m["verdict"] == "FAIL", st)
    # It must fail for the RIGHT reason: only the deliberately false assertion failed; login etc. succeeded (review of 7ca18511).
    recs = [json.loads(f.read_text()) for f in (run_dir / "raw" / "assertions").glob("*.json")]
    asserts = [a for r in recs for a in r["assertions"]]
    failed = [a["title"] for a in asserts if not a["ok"]]
    assert record(c, "only the deliberate assertion failed", failed == ["deliberately false assertion"] and len(asserts) > len(failed),
                  {"failed": failed, "total": len(asserts)})
    errs = verify_run(run_dir, verifier_key(), {"B0-003": "ui"})
    assert record(c, "negative-control evidence complete and readable", errs == [], errs)
    # evaluate at the stage the negative run was collected under (S0, or S1 in cumulative regression)
    g = gate.evaluate(gate.GateInputs(stage=env["STAGE"], candidate_sha=m["candidate_sha"], catalog=[x for x in catalog() if x["case_id"] == "B0-003"],
                                      registry=registry(), run_dirs=[run_dir], key=verifier_key(),
                                      review={"review_id": "control", "author": "a", "reviewer": "b",
                                              "candidate_sha": m["candidate_sha"], "verdict": "approve"},
                                      approvals={}))
    assert record(c, "gate rejects negative-control run (NO-GO)", g["verdict"] == "NO-GO" and g["failed_case_ids"] == ["B0-003"], g["verdict"])
