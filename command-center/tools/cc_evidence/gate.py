"""Machine gate (SPEC §12). FAIL beats BLOCKED; only all-true checks produce GO. No UI override."""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .verify import verify_run

STAGES = ["S0", "S1", "S2", "S3", "S4", "S5", "S6", "S7"]
# Owner approvals each stage requires (SPEC §8/§13). Cumulative: later stages also need earlier ones.
REQUIRED_APPROVALS: dict[str, list[str]] = {
    "S0": ["license", "security_plan", "contracts_freeze", "independent_verifier"],
    "S4": ["gitlab_sandbox"],
    "S6": ["live_credentials", "data_egress_policy"],
    "S7": ["release"],
}


@dataclass
class GateInputs:
    stage: str
    candidate_sha: str
    catalog: list[dict[str, Any]]
    registry: dict[str, str]
    run_dirs: list[Path]
    key: bytes
    review: dict[str, Any] | None
    approvals: dict[str, bool]
    author_identities: set[str] = field(default_factory=set)
    required_tests: dict[str, list[str]] = field(default_factory=dict)
    spec_digest: str | None = None
    allowed_profiles: dict[str, set[str]] = field(default_factory=lambda: {"fake": {"fake"}, "sandbox": {"sandbox"}, "live": {"live"}})


def _required_cases(inp: GateInputs) -> list[dict[str, Any]]:
    upto = STAGES.index(inp.stage)
    return [c for c in inp.catalog if c.get("required") and STAGES.index(c["stage"]) <= upto]


def evaluate(inp: GateInputs) -> dict[str, Any]:
    checks: list[dict[str, str]] = []
    evidence_errors: list[str] = []
    required = _required_cases(inp)
    modes = {c["case_id"]: c["mode"] for c in inp.catalog}
    profiles = {c["case_id"]: c["profile"] for c in inp.catalog}

    # Collect results from verified runs of this exact candidate only.
    statuses: dict[str, list[str]] = {}
    ui_passes: set[str] = set()
    passed_tests: dict[str, set[str]] = {}
    passed_types: dict[str, set[str]] = {}
    for rd in inp.run_dirs:
        try:
            m = json.loads((rd / "manifest.json").read_text())
        except (OSError, json.JSONDecodeError):
            # A run without a readable manifest (crashed collector, deleted file) must not silently disappear.
            evidence_errors.append(f"{rd.name}: run without readable manifest (crashed/incomplete run)")
            continue
        if m.get("candidate_sha") != inp.candidate_sha:
            checks.append({"name": f"run:{rd.name}", "status": "blocked", "detail": "different candidate_sha; ignored"})
            continue
        if m.get("stage") != inp.stage and m.get("stage") in STAGES and STAGES.index(m["stage"]) > STAGES.index(inp.stage):
            checks.append({"name": f"run:{rd.name}", "status": "blocked", "detail": f"run stage {m.get('stage')} is later than gate stage; ignored"})
            continue
        if inp.spec_digest and m.get("spec_digest") != inp.spec_digest:
            checks.append({"name": f"run:{rd.name}", "status": "blocked", "detail": "collected under a different spec digest; ignored"})
            continue
        terminal_cases = {a.get("case_id") for a in m.get("artifacts", []) if a.get("type") in ("command_log", "terminal_recording")}
        run_modes = {r["case_id"]: "terminal" if r["case_id"] in terminal_cases else modes.get(r["case_id"], "terminal") for r in m.get("results", [])}
        errs = verify_run(rd, inp.key, run_modes)
        if errs:
            evidence_errors.extend(errs)
        for r in m.get("results", []):
            cid = r["case_id"]
            if m.get("profile") not in inp.allowed_profiles.get(profiles.get(cid, "fake"), set()):
                checks.append({"name": f"profile:{cid}", "status": "fail", "detail": f"run profile {m.get('profile')} not valid for {profiles.get(cid)}"})
                statuses.setdefault(cid, []).append("FAIL")
                continue
            statuses.setdefault(cid, []).append(r["status"])
            if r["status"] == "PASS" and not errs:
                passed_tests.setdefault(cid, set()).update(t["name"] for t in r.get("tests", []) if t.get("status") == "PASS")
                ids = set(r.get("evidence_ids", []))
                passed_types.setdefault(cid, set()).update(a["type"] for a in m.get("artifacts", []) if a.get("id") in ids)
                if run_modes.get(cid) == "ui":
                    ui_passes.add(cid)

    missing, failed = [], []
    for c in required:
        cid = c["case_id"]
        if cid not in inp.registry:
            checks.append({"name": f"registered:{cid}", "status": "blocked", "detail": "no executable_path in registry"})
            if cid not in missing:
                missing.append(cid)
        seen = statuses.get(cid, [])
        if not seen:
            if cid not in missing:
                missing.append(cid)
            continue
        if "PASS" in seen and any(s != "PASS" for s in seen):
            checks.append({"name": f"flaky:{cid}", "status": "fail", "detail": f"mixed results {seen} on same candidate"})
            failed.append(cid)
        elif all(s == "PASS" for s in seen):
            checks.append({"name": f"case:{cid}", "status": "pass"})
            if c["mode"] == "ui" and cid not in ui_passes:
                checks.append({"name": f"ui-evidence:{cid}", "status": "blocked", "detail": "no passing run with video/trace/screenshots"})
                missing.append(cid)
            need_tests = set(inp.required_tests.get(cid, []))
            if need_tests - passed_tests.get(cid, set()):
                checks.append({"name": f"tests:{cid}", "status": "blocked",
                               "detail": f"registered tests not passed on candidate: {sorted(need_tests - passed_tests.get(cid, set()))}"})
                missing.append(cid)
            need_ev = set(c.get("required_evidence", []))
            if need_ev - passed_types.get(cid, set()):
                checks.append({"name": f"required-evidence:{cid}", "status": "fail", "detail": f"missing {sorted(need_ev - passed_types.get(cid, set()))}"})
                failed.append(cid)
        elif any(s in ("FAIL", "EVIDENCE_INCOMPLETE", "FLAKY") for s in seen):
            checks.append({"name": f"case:{cid}", "status": "fail", "detail": ",".join(seen)})
            failed.append(cid)
        else:  # SKIPPED / BLOCKED / NOT_RUN / INFRA_ERROR are never PASS
            checks.append({"name": f"case:{cid}", "status": "blocked", "detail": ",".join(seen)})
            missing.append(cid)

    checks.append({"name": "evidence", "status": "fail" if evidence_errors else "pass"})

    rv = inp.review
    review_id = None
    if rv is None:
        checks.append({"name": "review", "status": "blocked", "detail": "no independent review recorded"})
    elif not all(isinstance(rv.get(k), str) and rv.get(k) for k in ("review_id", "author", "reviewer", "candidate_sha", "verdict")):
        review_id = rv.get("review_id") if isinstance(rv.get("review_id"), str) else None
        checks.append({"name": "review", "status": "blocked", "detail": "review record incomplete (needs review_id/author/reviewer/candidate_sha/verdict)"})
    else:
        review_id = rv.get("review_id")
        if rv.get("reviewer") in inp.author_identities or rv.get("reviewer") == rv.get("author"):
            checks.append({"name": "review", "status": "fail", "detail": "self-review is forbidden"})
        elif rv.get("candidate_sha") != inp.candidate_sha:
            checks.append({"name": "review", "status": "blocked", "detail": "review bound to a different candidate"})
        elif rv.get("verdict") != "approve":
            checks.append({"name": "review", "status": "fail", "detail": f"verdict {rv.get('verdict')}"})
        else:
            checks.append({"name": "review", "status": "pass"})

    needed = {a for st in STAGES[: STAGES.index(inp.stage) + 1] for a in REQUIRED_APPROVALS.get(st, [])}
    for name in sorted(needed | set(inp.approvals)):
        checks.append({"name": f"approval:{name}", "status": "pass" if inp.approvals.get(name) else "blocked"})

    if missing:
        checks.append({"name": "coverage", "status": "blocked", "detail": f"missing {sorted(missing)}"})
    if not required:
        checks.append({"name": "required-cases", "status": "blocked", "detail": "stage has zero required cases; refusing vacuous GO"})

    statuses_all = {c["status"] for c in checks}
    verdict = "NO-GO" if "fail" in statuses_all or failed else "BLOCKED" if "blocked" in statuses_all else "GO"
    return {
        "stage": inp.stage, "candidate_sha": inp.candidate_sha, "verdict": verdict, "checks": checks,
        "missing_case_ids": sorted(set(missing)), "failed_case_ids": sorted(set(failed)),
        "evidence_errors": evidence_errors, "review_id": review_id,
        "generated_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
