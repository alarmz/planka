"""Fixtures that build real on-disk evidence runs (files, hashes, signature) for verifier/gate tests."""
from __future__ import annotations

import hashlib
import json
import subprocess
import uuid
from pathlib import Path

import pytest
from cc_evidence import manifest as mf

CAND = "a" * 40
OTHER = "b" * 40
SPEC = "c" * 64
KEY = b"unit-test-verifier-key"

UI_TYPES = ["video", "trace", "final_screenshot", "checkpoint_screenshot", "assertion_result", "service_log"]
TERM_TYPES = ["terminal_recording", "command_log", "assertion_result", "service_log"]


def _video(path: Path) -> None:
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=5", "-t", "1",
                    "-c:v", "libvpx", str(path)], check=True)


def write_artifact(run_dir: Path, case_id: str, typ: str, idx: int = 0) -> dict:
    ext = {"video": "webm", "trace": "zip", "final_screenshot": "png", "checkpoint_screenshot": "png", "terminal_recording": "typescript"}.get(typ, "json")
    rel = f"e2e/{case_id}/0/{typ}-{idx}.{ext}"
    p = run_dir / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    if typ == "video":
        _video(p)
    elif ext == "png":
        p.write_bytes(b"\x89PNG\r\n\x1a\n" + b"x" * 64)
    elif ext == "zip":
        p.write_bytes(b"PK\x03\x04" + b"y" * 64)
    else:
        p.write_text(json.dumps({"case_id": case_id, "type": typ, "ok": True}))
    data = p.read_bytes()
    return {"id": f"{case_id}-{typ}-{idx}", "type": typ, "case_id": case_id, "relpath": rel, "bytes": len(data),
            "sha256": hashlib.sha256(data).hexdigest(), "sensitivity": "synthetic"}


@pytest.fixture()
def make_run(tmp_path: Path):
    def _make(cases: dict[str, tuple[str, str]], *, stage: str = "S0", candidate: str = CAND, sign: bool = True,
              drop: tuple[str, str] | None = None) -> Path:
        """cases: case_id -> (mode, status)."""
        run_id = str(uuid.uuid4())
        run_dir = tmp_path / run_id
        run_dir.mkdir()
        artifacts, results = [], []
        for cid, (mode, status) in cases.items():
            types = UI_TYPES if mode == "ui" else TERM_TYPES
            ids = []
            for t in types:
                if drop == (cid, t):
                    continue
                a = write_artifact(run_dir, cid, t)
                artifacts.append(a)
                ids.append(a["id"])
            results.append({"case_id": cid, "revision": 1, "status": status, "attempt": 0, "duration_ms": 10,
                            "assertions_count": 3, "evidence_ids": ids, "tests": [{"name": f"{cid}-t", "status": status}]})
        m = {"schema_version": 1, "run_id": run_id, "project_id": "command-center", "task_id": None, "stage": stage,
             "profile": "fake", "spec_digest": SPEC, "commit_sha": candidate, "candidate_sha": candidate, "target_sha": None,
             "env_digest": "d" * 64, "started_at": "2026-12-11T00:00:00Z", "finished_at": "2026-12-11T00:01:00Z",
             "runner_identity": "alarm", "verifier_identity": "cc-verifier", "command_ref": "make test-e2e",
             "expected_case_ids": list(cases), "results": results, "artifacts": artifacts, "verdict": "PASS",
             "signature_ref": None}
        if sign:
            m["signature_ref"] = mf.sign(m, KEY)
        (run_dir / "manifest.json").write_text(json.dumps(m))
        return run_dir
    return _make
