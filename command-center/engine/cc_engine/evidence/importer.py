"""Import a REAL evidence run (manifest + artifacts) into the Engine's test-run index (W7, SPEC §10).

The manifest is verified first with the same verifier the gate uses (signature, artifact hashes, required
evidence); anything that fails verification is refused and nothing is written. Artifacts stay where they are;
only metadata and the manifest are indexed.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
from typing import Any

from psycopg.types.json import Jsonb

from cc_engine.db.conn import tx

ROOT = Path(__file__).resolve().parents[3]
KEY_FILE = ROOT / ".state" / "verifier.key"


def store_root() -> Path:
    """Host side of the evidence store the Engine mounts read-only (ADR-0016 §2)."""
    return Path(os.environ.get("CC_EVIDENCE_STORE", ROOT / ".state" / "evidence-s1"))


def _verify(run_dir: Path, m: dict[str, Any]) -> tuple[list[str], list[str]]:
    """(refusals, artifact findings). A manifest the verifier did not sign, or one that breaks the schema, is refused;
    artifact-level findings of a signed manifest (missing / altered / undecodable files) only make it EVIDENCE_INCOMPLETE."""
    from cc_evidence import manifest as mfmod  # tools/ on PYTHONPATH (host-side admin only)
    from cc_evidence import verify

    if not KEY_FILE.exists():
        return ["verifier key missing: cannot check the manifest signature"], []
    key = bytes.fromhex(KEY_FILE.read_text().strip())
    refusals = list(mfmod.schema_errors(m, "evidence-manifest.schema.json"))
    if not mfmod.signature_valid(m, key):
        refusals.append("verifier signature missing or invalid")
    if refusals:
        return refusals, []
    return [], verify.verify_run(run_dir, key)


def import_run(dsn: str, run_dir: Path, project_id: str, task_id: str | None) -> str:
    mf = run_dir / "manifest.json"
    if not mf.is_file():
        raise ValueError("no manifest.json in run dir")
    raw = mf.read_bytes()
    m: dict[str, Any] = json.loads(raw)
    refusals, findings = _verify(run_dir, m)
    if refusals:
        raise ValueError("; ".join(refusals[:5]))
    from cc_engine.domain import service, testcenter
    try:
        with tx(dsn) as conn:
            if task_id:
                t = conn.execute("select project_id from engine.tasks where id = %s", [task_id]).fetchone()
                if not t or str(t["project_id"]) != str(project_id):
                    raise ValueError("task does not belong to the project")
            elif not conn.execute("select 1 from engine.projects where id = %s", [project_id]).fetchone():
                raise ValueError("unknown project")
            sha = hashlib.sha256(raw).hexdigest()
            old = conn.execute("select manifest_sha256 from engine.test_runs where run_id = %s", [m["run_id"]]).fetchone()
            if old and old["manifest_sha256"] != sha:
                raise ValueError("a different manifest with the same run_id is already indexed")
            if not old:
                conn.execute("""insert into engine.test_runs (run_id, stage, commit_sha, candidate_sha, status, case_ids, manifest_sha256, manifest)
                                values (%s,%s,%s,%s,%s,%s,%s,%s)""",
                             [m["run_id"], m["stage"], m["commit_sha"], m.get("candidate_sha"), m["verdict"],
                              [r["case_id"] for r in m["results"]], sha, Jsonb(m)])
            conn.execute("""insert into engine.test_run_links (run_id, project_id, task_id) values (%s,%s,%s)
                            on conflict do nothing""", [m["run_id"], project_id, task_id])
            testcenter.index_run(conn, run_dir, m, project_id, store_root(), findings)
    except testcenter.QuotaRefused as q:
        # the import is rolled back; the critical attention and the refusal are recorded on their own (SPEC §10)
        with tx(dsn) as conn:
            testcenter.quota_attention(conn, q.project_id, q.level)
            service.audit(conn, "admin:import-run", "evidence.quota_refused", f"project:{q.project_id}", f"run {m['run_id']} not stored", None)
        raise
    return str(m["run_id"])
