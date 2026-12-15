"""E5-004 錯 SHA/缺測試/skip (FR-E5-004, owner W8, profile fake, mode terminal). ADR-0016: the existing verifier and gate, unchanged.

Given 有合法 manifest 及多種變異 / When 分別傳入錯 candidate、缺 mandatory ID、skip、假簽章 / Then 全部 gate 拒絕；正向對照 GO.

The positive control is a REAL signed run of this host (the latest official contract run, B0-006) evaluated with explicit
synthetic gate inputs (approvals + an independent review record built here, never written to docs/acceptance). Each variant
changes exactly one thing on a copy of that run.
"""
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

from conftest import ROOT, blocked

sys.path.insert(0, str(ROOT / "tools"))
from cc_evidence import cli, gate  # noqa: E402
from cc_evidence import manifest as mf  # noqa: E402

CASE = "B0-006"


def a_contract_run() -> Path | None:
    runs = []
    for p in (ROOT / "artifacts" / "command-center").glob("S[0-7]/*/*/manifest.json"):
        m = json.loads(p.read_text())
        if [r["case_id"] for r in m["results"]] == [CASE] and m["verdict"] == "PASS":
            runs.append((m["finished_at"], p.parent))
    return max(runs)[1] if runs else None


def inputs(run: Path, sha: str, catalog: list[dict], stage: str, **kw) -> gate.GateInputs:
    approvals = {a: True for st in gate.STAGES[: gate.STAGES.index(stage) + 1] for a in gate.REQUIRED_APPROVALS.get(st, [])}
    review = {"review_id": "e5-004-positive-control", "author": "claude-ai01", "reviewer": "codex-ai01", "candidate_sha": sha, "verdict": "approve"}
    return gate.GateInputs(stage=stage, candidate_sha=sha, catalog=catalog, registry={c["case_id"]: "tests/contract" for c in catalog},
                           run_dirs=[run], key=cli.verifier_key(), review=review, approvals=approvals, author_identities={"claude-ai01"},
                           **kw)


def resign(run: Path, edit) -> None:
    m = json.loads((run / "manifest.json").read_text())
    edit(m)
    m["signature_ref"] = mf.sign(m, cli.verifier_key())
    (run / "manifest.json").write_text(json.dumps(m, indent=2))


def test_E5_004_gate_rejects_wrong_sha_missing_case_skip_and_forged_signature(record, tmp_path):
    src = a_contract_run()
    if src is None:
        blocked("no signed official contract run (B0-006) on this host")
    m = json.loads((src / "manifest.json").read_text())
    sha, st = m["candidate_sha"], m["stage"]  # the gate stage of the run itself (a later-stage run is ignored by an earlier gate)
    base = [dict(next(c for c in cli.catalog() if c["case_id"] == CASE), stage="S0")]

    def copy(name: str) -> Path:
        d = tmp_path / name / m["run_id"]
        shutil.copytree(src, d, symlinks=True)
        return d

    pos = gate.evaluate(inputs(copy("positive"), sha, base, st))
    record("E5-004", "positive control: the untouched signed run with all gate inputs present is GO", pos["verdict"] == "GO",
           {k: pos[k] for k in ("verdict", "missing_case_ids", "failed_case_ids", "evidence_errors")})

    wrong = gate.evaluate(inputs(copy("wrong-sha"), "f" * 40, base, st))
    record("E5-004", "wrong candidate SHA: the run is ignored and the gate is not GO", wrong["verdict"] != "GO" and CASE in wrong["missing_case_ids"],
           {k: wrong[k] for k in ("verdict", "missing_case_ids")})

    extra = {**next(c for c in cli.catalog() if c["case_id"] == "B0-005"), "stage": "S0"}
    miss = gate.evaluate(inputs(copy("missing"), sha, [*base, extra], st))
    record("E5-004", "missing mandatory case id: not GO, the id is reported missing", miss["verdict"] != "GO" and "B0-005" in miss["missing_case_ids"],
           {k: miss[k] for k in ("verdict", "missing_case_ids")})

    sk = copy("skip")
    resign(sk, lambda x: [r.update(status="SKIPPED") for r in x["results"]])
    skip = gate.evaluate(inputs(sk, sha, base, st))
    record("E5-004", "SKIPPED (even correctly signed) is never PASS: not GO", skip["verdict"] != "GO" and CASE in skip["missing_case_ids"],
           {k: skip[k] for k in ("verdict", "missing_case_ids", "failed_case_ids")})

    fk = copy("forged")
    doc = json.loads((fk / "manifest.json").read_text())
    doc["signature_ref"] = mf.sign(doc, b"not-the-verifier-key" * 2)
    (fk / "manifest.json").write_text(json.dumps(doc, indent=2))
    forged = gate.evaluate(inputs(fk, sha, base, st))
    record("E5-004", "forged signature: evidence error and NO-GO", forged["verdict"] == "NO-GO" and any("signature" in e for e in forged["evidence_errors"]),
           {k: forged[k] for k in ("verdict", "evidence_errors")})

    tp = copy("tampered")
    t = json.loads((tp / "manifest.json").read_text())
    t["results"][0]["status"] = "PASS"
    t["results"][0]["assertions_count"] = 999  # PASS metadata edited without the key
    (tp / "manifest.json").write_text(json.dumps(t, indent=2))
    tampered = gate.evaluate(inputs(tp, sha, base, st))
    record("E5-004", "edited PASS metadata without re-signing: NO-GO", tampered["verdict"] == "NO-GO", {k: tampered[k] for k in ("verdict", "evidence_errors")})

    assert pos["verdict"] == "GO", pos
    assert all(v["verdict"] != "GO" for v in (wrong, miss, skip, forged, tampered))
    assert forged["verdict"] == "NO-GO" and tampered["verdict"] == "NO-GO"
