"""B0-004 版本與授權盤點 (FR-B0-004, W1, terminal).
Given 候選 Planka/CLI/GitLab 資源可查; When 執行 doctor; Then 報告含版本、範圍、限制及 ADR；不印 secret；無未解決阻擋決策。"""
import json
import os
import re

from conftest import ROOT, blocked, run

SECRET_PATTERNS = [r"glpat-[A-Za-z0-9_-]{10,}", r"sk-[A-Za-z0-9]{20,}", r"ghp_[A-Za-z0-9]{20,}", r"-----BEGIN [A-Z ]*PRIVATE KEY-----",
                   r"(?i)password\s*[=:]\s*\S+", r"(?i)authorization:\s*bearer\s+\S+", r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"]


def _doctor():
    p = run(["bash", "scripts/doctor.sh"])
    assert p.returncode == 0, p.stderr
    return p.stdout, json.loads(p.stdout)


def test_B0_004_report_contents_and_redaction(record):
    raw, rep = _doctor()
    c = "B0-004"
    assert record(c, "planka version pinned", rep["planka"]["version"] == "2.3.1" and "@sha256:" in rep["planka"]["pinned_image"])
    assert record(c, "license recorded, no Pro/EE files", rep["planka"]["license"]["name"] == "PLANKA Community License"
                  and rep["planka"]["license"]["pro_enterprise_files_in_tree"] == 0)
    assert record(c, "api capabilities recorded", rep["planka"]["api"]["webhooks"] is True and rep["planka"]["api"]["webhook_signature"] is False)
    assert record(c, "8 candidate accounts inventoried", sorted(a["unix_user"] for a in rep["agents"]) == sorted(
        ["claude-ai01", "claude-ai02", "claude-mis", "claude-alarmchang", "codex-ai01", "codex-ai02", "codex-mis", "codex-alarmchang"]))
    assert record(c, "agent homes not readable by operator", all(not a["home_readable_by_operator"] for a in rep["agents"]))
    assert record(c, "CLI versions captured", rep["environment"]["tools"]["claude_cli"] != "MISSING" and rep["environment"]["tools"]["codex_cli"] != "MISSING")
    assert record(c, "gitlab section present", "status" in rep["gitlab"])
    hits = [p for p in SECRET_PATTERNS if re.search(p, raw)]
    admin_pw = os.environ.get("CC_ADMIN_PASSWORD") or ""
    assert record(c, "no secret patterns in output", hits == [], hits)
    assert record(c, "synthetic admin password not printed", not admin_pw or admin_pw not in raw)
    adr = sorted(p.name for p in (ROOT / "docs" / "adr").glob("ADR-*.md"))
    assert record(c, "ADRs present", len(adr) >= 5, adr)


def test_B0_004_no_unresolved_blocking_decisions(record):
    _, rep = _doctor()
    open_items = rep["unresolved_blocking_decisions"]
    record("B0-004", "no unresolved blocking decisions", not open_items, [d["id"] for d in open_items])
    if open_items:
        blocked("unresolved owner decisions: " + ", ".join(f"{d['id']} {d['topic']}" for d in open_items))
