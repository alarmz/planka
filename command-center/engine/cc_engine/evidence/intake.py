"""Run intake (ADR-0016 §9, SPEC §3.5 EVIDENCE_INCOMPLETE). The signature and schema decide whether a run is admitted at all
(the importer refuses anything the verifier did not sign). Within an admitted run each artifact is checked again here: only
files that are regular, inside the run and match their recorded size and sha256 are stored. A PASS whose required evidence is
not all stored is shown as EVIDENCE_INCOMPLETE; it is never a PASS in the Test Center.
"""
from __future__ import annotations

import hashlib
import os
import stat
from pathlib import Path
from typing import Any


def _sha(p: Path) -> tuple[str, int]:
    h, n = hashlib.sha256(), 0
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
            n += len(chunk)
    return h.hexdigest(), n


def classify(run_dir: Path, artifacts: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, str]]:
    root = run_dir.resolve()
    ok: list[dict[str, Any]] = []
    problems: dict[str, str] = {}
    for a in artifacts:
        p = run_dir / a["relpath"]
        try:
            st = os.lstat(p)
        except FileNotFoundError:
            problems[a["id"]] = "outside_run" if root not in (run_dir / a["relpath"]).resolve().parents else "missing"
            continue
        except OSError:
            problems[a["id"]] = "unreadable"
            continue
        if root not in p.resolve().parents:
            problems[a["id"]] = "outside_run"
        elif not stat.S_ISREG(st.st_mode):
            problems[a["id"]] = "not_regular"
        else:
            try:
                digest = _sha(p)
            except OSError:
                problems[a["id"]] = "unreadable"
                continue
            if digest != (a["sha256"], int(a["bytes"])):
                problems[a["id"]] = "hash_mismatch"
            else:
                ok.append(a)
    return ok, problems


def _named_case(finding: str, case_ids: set[str]) -> str | None:
    """The verifier prefixes each finding with `<case>:` or `<case>/<type> (...)`; anything else concerns the whole run."""
    head = finding.split(":", 1)[0].split("/", 1)[0].strip()
    return head if head in case_ids else None


def case_statuses(results: list[dict[str, Any]], stored: dict[str, set[str]], need: dict[str, list[str]],
                  findings: list[str] | None = None) -> dict[str, str]:
    """Per case: a PASS is kept only with all its required evidence stored and no verifier finding against it (or the run);
    FAIL then PASS of the same case within the run is FLAKY (SPEC §9); a FAIL stays FAIL."""
    ids = {r["case_id"] for r in results}
    flagged: set[str] = set()
    for f in findings or []:
        c = _named_case(f, ids)
        flagged |= {c} if c else ids
    out: dict[str, str] = {}
    for r in sorted(results, key=lambda x: int(x.get("attempt", 0))):
        cid, st = r["case_id"], r["status"]
        if st == "PASS" and (cid in flagged or set(need.get(cid, [])) - stored.get(cid, set())):
            st = "EVIDENCE_INCOMPLETE"
        prev = out.get(cid)
        if prev in ("FAIL", "FLAKY") and st == "PASS":
            st = "FLAKY"
        elif prev is not None and prev != "PASS" and st == "PASS":
            st = prev
        out[cid] = st
    return out
