"""E5-009 證據容量不足 (FR-E5-009, owner W8, profile fake, mode terminal). ADR-0016 §7.

Given 隔離 artifact store quota / When 達 80% / 95%，執行 required test / Then 告警並阻擋缺證據 gate；不關錄影；audit 可查.

Real signed runs of this host (S1..S7 buckets; S0 is reserved for E5-010) are imported into a fresh project whose quota is set
so the import lands at >= 80% and then >= 95%. The part "95% blocks the corresponding gate" needs a change of the evidence gate,
which SPEC §6.2 reserves for owner + independent reviewer approval: it is recorded BLOCKED, never passed.
"""
from __future__ import annotations

import json
import uuid
from pathlib import Path

from cc_testkit.dbq import query
from cc_testkit.stack import ROOT as KIT_ROOT
from cc_testkit.stack import Stack, admin
from conftest import ROOT, blocked

SPEC_CASES = KIT_ROOT.parent / "docs" / "Planka_AI_Command_Center_Spec_v1.0" / "acceptance-cases.json"


def runs_with_required_cases() -> list[tuple[Path, dict]]:
    out = []
    for p in sorted((ROOT / "artifacts" / "command-center").glob("S[1-7]/*/*/manifest.json")):
        m = json.loads(p.read_text())
        if m["artifacts"] and m["verdict"] in ("PASS", "FAIL", "BLOCKED"):
            out.append((p.parent, m))
    return sorted(out, key=lambda x: x[1]["finished_at"])


def bytes_of(*ms: dict) -> int:
    """The quota counts each stored blob once (content-addressed by sha256)."""
    return sum({a["sha256"]: int(a["bytes"]) for m in ms for a in m["artifacts"]}.values())


def test_E5_009_quota_warns_at_80_and_95_keeps_required_evidence(record):
    st = Stack()
    project = st.seed_board(f"E5-009-{uuid.uuid4().hex[:6]}")["project_id"]
    admin("import-catalog", "--catalog", str(SPEC_CASES), "--registry", str(ROOT / "tests" / "registry.json"))
    runs = runs_with_required_cases()
    if len(runs) < 2:
        blocked("fewer than two signed S1..S7 runs on this host")
    (a_dir, a), (b_dir, b) = runs[-2], runs[-1]
    if a["run_id"] == b["run_id"]:
        blocked("no two distinct runs")
    # >= 80% after the first run
    admin("set-evidence-quota", "--project-id", project, "--bytes", str(int(bytes_of(a) / 0.85)))
    admin("import-run", "--run-dir", str(a_dir), "--project-id", project)
    warn = query("select severity, state from engine.attentions where dedup_key = %s", [f"project:{project}:evidence_quota_warning"])
    record("E5-009", "80%: a warning attention is raised", bool(warn) and warn[0]["severity"] == "warning", warn)
    # >= 95% with the second (required) run: critical attention, and the required evidence is still stored in full
    admin("set-evidence-quota", "--project-id", project, "--bytes", str(int(bytes_of(a, b) / 0.97)))
    admin("import-run", "--run-dir", str(b_dir), "--project-id", project)
    crit = query("select severity from engine.attentions where dedup_key = %s", [f"project:{project}:evidence_quota_critical"])
    record("E5-009", "95%: a critical attention is raised", bool(crit) and crit[0]["severity"] == "critical", crit)
    stored = query("select count(*)::int as n from engine.evidence where run_id = %s and state = 'stored'", [b["run_id"]])[0]["n"]
    record("E5-009", "recording is not switched off: every artifact of the required run is stored", stored == len(b["artifacts"]),
           {"stored": stored, "manifest": len(b["artifacts"])})
    aud = query("select count(*)::int as n from engine.audit where action = 'evidence.quota' and object = %s", [f"project:{project}"])[0]["n"]
    record("E5-009", "quota changes are audited", aud >= 2, aud)
    assert warn and warn[0]["severity"] == "warning"
    assert crit and crit[0]["severity"] == "critical"
    assert stored == len(b["artifacts"]) and aud >= 2
    record("E5-009", "95% blocks the corresponding gate", False, "needs an evidence-gate change: SPEC §6.2 owner + independent reviewer approval")
    blocked("95% gate blocking needs an evidence-gate change that SPEC §6.2 reserves for owner + independent reviewer approval")
