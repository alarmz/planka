"""S5 Test & Evidence Center API on the real ccs1 stack (ADR-0016). Regression suite, not an acceptance case: E5-xxx keep
their own e2e/terminal tests. Uses a real, signed run produced by the official S3 e2e suite."""
from __future__ import annotations

import hashlib
import json
import uuid
from pathlib import Path

import pytest
from cc_testkit.dbq import query
from cc_testkit.stack import ROOT, Stack, admin

SPEC_CASES = ROOT.parent / "docs" / "Planka_AI_Command_Center_Spec_v1.0" / "acceptance-cases.json"


def a_signed_e2e_run() -> Path:
    runs = sorted((ROOT / "artifacts" / "command-center" / "S3").glob("*/*/manifest.json"), key=lambda p: p.stat().st_mtime)
    for mf in reversed(runs):
        m = json.loads(mf.read_text())
        if any(a["type"] == "video" for a in m["artifacts"]) and any(a["type"] == "trace" for a in m["artifacts"]):
            return mf.parent
    pytest.skip("no signed S3 e2e run with video on this host")  # precondition, reported as SKIP, never PASS
    raise AssertionError  # unreachable


@pytest.fixture(scope="module")
def setup():
    st = Stack()
    project = st.seed_board(f"IT-S5-{uuid.uuid4().hex[:6]}")["project_id"]
    other = st.seed_board(f"IT-S5o-{uuid.uuid4().hex[:6]}")["project_id"]
    cat = admin("import-catalog", "--catalog", str(SPEC_CASES), "--registry", str(ROOT / "tests" / "registry.json"))
    run_dir = a_signed_e2e_run()
    run_id = admin("import-run", "--run-dir", str(run_dir), "--project-id", project)["run_id"]
    admin("grant", "--username", st.env["CC_VIEWER_USERNAME"], "--project-id", other, "--role", "viewer")
    return {"st": st, "project": project, "run_id": run_id, "run_dir": run_dir, "catalog": cat}


def test_catalog_lists_every_case_with_planned_ones_and_uncovered_requirements(setup):
    op = setup["st"].engine_as("operator")
    reg = op.get("/api/v1/test-cases")  # OpenAPI listTestCases: the executable registry only
    assert reg.status == 200 and reg.body["schema_version"] == 1, reg.body
    assert {e["case_id"] for e in reg.body["entries"]} == {e["case_id"] for e in json.loads((ROOT / "tests" / "registry.json").read_text())["entries"]}
    r = op.get("/api/v1/test-catalog")
    assert r.status == 200, r.body
    by = {c["case_id"]: c for c in r.body["items"]}
    spec = json.loads(SPEC_CASES.read_text())["cases"]
    assert set(by) == {c["case_id"] for c in spec}
    assert by["B0-001"]["status"] == "REGISTERED" and by["L6-001"]["status"] == "PLANNED"
    assert "FR-L6-001" in r.body["uncovered_requirements"]
    for path in ("/api/v1/test-cases/B0-001", "/api/v1/test-catalog/B0-001"):
        assert op.post(path, {"required": False}).status in (404, 405), "mandatory status has no write API"
    h = op.get("/api/v1/test-catalog/B0-001")
    assert h.status == 200 and h.body["case"]["required"] is True and any(x["run_id"] == setup["run_id"] for x in h.body["runs"])


def test_evidence_items_are_listed_and_video_streams_with_range(setup):
    op = setup["st"].engine_as("operator")
    r = op.get(f"/api/v1/test-runs/{setup['run_id']}/evidence-items")
    assert r.status == 200, r.body
    items = r.body["items"]
    video = next(i for i in items if i["type"] == "video")
    full = op.get_raw(f"/api/v1/evidence/{video['id']}/content")
    assert full.status == 200 and hashlib.sha256(full.data).hexdigest() == video["sha256"] and len(full.data) == video["bytes"]
    assert full.headers["content-type"] == "video/webm"
    part = op.get_raw(f"/api/v1/evidence/{video['id']}/content", headers={"Range": "bytes=0-99"})
    assert part.status == 206 and part.data == full.data[:100]
    assert part.headers["content-range"] == f"bytes 0-99/{video['bytes']}"
    bad = op.get_raw(f"/api/v1/evidence/{video['id']}/content", headers={"Range": f"bytes={video['bytes']}-"})
    assert bad.status == 416


def test_trace_and_report_are_sandboxed_downloads(setup):
    op = setup["st"].engine_as("operator")
    items = op.get(f"/api/v1/test-runs/{setup['run_id']}/evidence-items").body["items"]
    for t in ("trace", "html_report"):
        i = next(x for x in items if x["type"] == t)
        r = op.get_raw(f"/api/v1/evidence/{i['id']}/content")
        assert r.status == 200
        assert r.headers["content-disposition"].startswith("attachment"), t
        assert "sandbox" in r.headers["content-security-policy"] and r.headers["x-content-type-options"] == "nosniff"


def test_evidence_of_another_project_is_not_found_and_access_is_audited(setup):
    st = setup["st"]
    op = st.engine_as("operator")
    vid = next(i for i in op.get(f"/api/v1/test-runs/{setup['run_id']}/evidence-items").body["items"] if i["type"] == "video")
    viewer = st.engine_as("viewer")  # viewer only on the other project
    assert viewer.get(f"/api/v1/test-runs/{setup['run_id']}/evidence-items").status == 404
    assert viewer.get_raw(f"/api/v1/evidence/{vid['id']}/content").status == 404
    assert op.get_raw(f"/api/v1/evidence/{uuid.uuid4()}/content").status == 404
    assert op.get_raw("/api/v1/evidence/..%2f..%2fetc%2fpasswd/content").status in (404, 422)
    rows = query("select actor, result from engine.audit where action = 'evidence.read' and object = %s", [f"evidence:{vid['id']}"])
    assert any(r["result"].startswith("denied") for r in rows) and any(r["result"].startswith("served") for r in rows), rows


def test_rerun_accepts_only_registered_cases_known_commits_and_listed_envs(setup):
    op = setup["st"].engine_as("operator")
    run = op.get(f"/api/v1/test-runs/{setup['run_id']}").body
    ok = op.post("/api/v1/test-runs", {"case_ids": ["B0-001"], "commit_sha": run["commit_sha"], "env": "fake"},
                 headers={"Idempotency-Key": f"it-{uuid.uuid4()}"})
    assert ok.status == 202 and ok.body["status"] == "NOT_RUN" and ok.body["run_id"] != setup["run_id"], ok.body
    assert any(x["run_id"] == ok.body["run_id"] and x["status"] == "NOT_RUN" for x in op.get("/api/v1/test-runs").body["items"])
    assert op.get(f"/api/v1/test-runs/{setup['run_id']}").status == 200, "the old run is kept"
    for body in ({"case_ids": ["B0-001"], "commit_sha": run["commit_sha"], "env": "fake", "command": "rm -rf /"},
                 {"case_ids": ["B0-001; rm -rf /"], "commit_sha": run["commit_sha"], "env": "fake"},
                 {"case_ids": ["X9-999"], "commit_sha": run["commit_sha"], "env": "fake"},
                 {"case_ids": ["L6-001"], "commit_sha": run["commit_sha"], "env": "fake"},
                 {"case_ids": ["B0-001"], "commit_sha": "0" * 40, "env": "fake"},
                 {"case_ids": ["B0-001"], "commit_sha": run["commit_sha"], "env": "production"},
                 {"case_ids": ["B0-001"], "commit_sha": run["commit_sha"], "env": "live"}):
        r = op.post("/api/v1/test-runs", body, headers={"Idempotency-Key": f"it-{uuid.uuid4()}"})
        assert r.status in (409, 422), f"{body} -> {r.status} {r.body}"
    viewer = setup["st"].engine_as("viewer")
    r = viewer.post("/api/v1/test-runs", {"case_ids": ["B0-001"], "commit_sha": run["commit_sha"], "env": "fake"},
                    headers={"Idempotency-Key": f"it-{uuid.uuid4()}"})
    assert r.status in (403, 409), "a viewer of another project cannot rerun this project's commit"
