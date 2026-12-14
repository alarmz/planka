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
        if root not in p.resolve().parents:
            problems[a["id"]] = "outside_run"
        elif not stat.S_ISREG(st.st_mode):
            problems[a["id"]] = "not_regular"
        elif _sha(p) != (a["sha256"], int(a["bytes"])):
            problems[a["id"]] = "hash_mismatch"
        else:
            ok.append(a)
    return ok, problems


def case_statuses(results: list[dict[str, Any]], stored: dict[str, set[str]], need: dict[str, list[str]]) -> dict[str, str]:
    out = {}
    for r in results:
        cid, st = r["case_id"], r["status"]
        if st == "PASS" and set(need.get(cid, [])) - stored.get(cid, set()):
            st = "EVIDENCE_INCOMPLETE"
        out[cid] = st
    return out
