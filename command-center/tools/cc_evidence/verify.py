"""Independent evidence verifier for one run directory (SPEC §10).

Checks: schema, verifier signature, path safety (no traversal / symlink / escape), size + sha256, non-empty,
decodable media (ffprobe for video), required evidence per case mode, results referencing real artifacts.
Returns a list of human-readable errors; empty list == verified.
"""
from __future__ import annotations

import hashlib
import json
import shutil
import subprocess  # noqa: S404 - fixed argv, no shell
from pathlib import Path
from typing import Any

from . import manifest as mf

REQUIRED = {
    "ui": ("video", "trace", "final_screenshot", "checkpoint_screenshot", "assertion_result", "service_log"),
    "terminal": ("terminal_recording", "command_log", "assertion_result", "service_log"),
}
MAGIC = {"final_screenshot": b"\x89PNG", "checkpoint_screenshot": b"\x89PNG", "trace": b"PK\x03\x04"}


def _video_decodable(path: Path) -> bool:
    ffprobe = shutil.which("ffprobe")
    if ffprobe is None:
        return False
    try:
        out = subprocess.run(  # noqa: S603
            [ffprobe, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name",
             "-of", "default=nw=1:nk=1", str(path)], capture_output=True, text=True, timeout=60, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return out.returncode == 0 and bool(out.stdout.strip())


def _case_modes(m: dict[str, Any], modes: dict[str, str] | None) -> dict[str, str]:
    if modes is not None:
        return modes
    # Infer: a case that carries any video artifact or is listed with a UI profile is a UI case.
    inferred: dict[str, str] = {}
    for r in m.get("results", []):
        types = {a["type"] for a in m.get("artifacts", []) if a.get("case_id") == r["case_id"]}
        inferred[r["case_id"]] = "ui" if types & {"video", "trace", "final_screenshot"} else "terminal"
    return inferred


def verify_run(run_dir: Path, key: bytes, case_modes: dict[str, str] | None = None) -> list[str]:
    errors: list[str] = []
    mpath = run_dir / "manifest.json"
    if not mpath.is_file() or mpath.is_symlink():
        return [f"{run_dir.name}: manifest.json missing"]
    try:
        m = json.loads(mpath.read_text())
    except json.JSONDecodeError as e:
        return [f"{run_dir.name}: manifest.json invalid JSON: {e}"]

    errors += [f"{run_dir.name}: {e}" for e in mf.schema_errors(m, "evidence-manifest.schema.json")]
    if not mf.signature_valid(m, key):
        errors.append(f"{run_dir.name}: verifier signature missing or invalid")
    if errors and any("schema" in e for e in errors):
        return errors  # don't touch the filesystem with an untrusted, malformed manifest

    root = run_dir.resolve()
    by_id: dict[str, dict[str, Any]] = {}
    for a in m["artifacts"]:
        by_id[a["id"]] = a
        p = run_dir / a["relpath"]
        label = f"{a.get('case_id')}/{a['type']} ({a['relpath']})"
        if p.is_symlink() or any(q.is_symlink() for q in p.parents if q != run_dir and root in q.resolve().parents):
            errors.append(f"{label}: symlink artifacts are not allowed")
            continue
        try:
            rp = p.resolve(strict=True)
        except FileNotFoundError:
            errors.append(f"{label}: file missing")
            continue
        if root not in rp.parents:
            errors.append(f"{label}: relpath escapes run directory")
            continue
        data = rp.read_bytes()
        if len(data) == 0:
            errors.append(f"{label}: empty file")
        if len(data) != a["bytes"]:
            errors.append(f"{label}: size mismatch ({len(data)} != {a['bytes']})")
        if hashlib.sha256(data).hexdigest() != a["sha256"]:
            errors.append(f"{label}: sha256 mismatch")
        magic = MAGIC.get(a["type"])
        if magic and not data.startswith(magic):
            errors.append(f"{label}: not decodable as {a['type']}")
        if a["type"] == "video" and not _video_decodable(rp):
            errors.append(f"{label}: video not decodable")

    modes = _case_modes(m, case_modes)
    for r in m["results"]:
        cid = r["case_id"]
        for eid in r["evidence_ids"]:
            if eid not in by_id:
                errors.append(f"{cid}: result references unknown evidence id {eid}")
        present = {by_id[e]["type"] for e in r["evidence_ids"] if e in by_id}
        for need in REQUIRED[modes.get(cid, "terminal")]:
            if need not in present:
                errors.append(f"{cid}: EVIDENCE_INCOMPLETE missing {need}")
        if r["status"] == "PASS" and r["assertions_count"] < 1:
            errors.append(f"{cid}: PASS with zero assertions")
    return errors
