"""Internal S3 review E8: a READY task whose specification got a newer revision is not dispatched (ADR-0012 §2,
SPEC §3.3 'never applied silently to work in progress' / 'unapproved never executes')."""
from __future__ import annotations

import time
import uuid

from cc_testkit.fleet import command, register
from cc_testkit.stack import Stack

from .test_review_batch1 import RawRunner, idem, task_of
from .test_review_batch2 import grant


def test_E8_a_newer_spec_revision_stops_dispatch_of_ready_work(tmp_path):
    st = Stack()
    op, owner = st.engine_as("operator"), st.engine_as("owner")
    project = st.seed_board(f"IT-E8-{uuid.uuid4().hex[:6]}")["project_id"]
    grant("owner", project, "owner", st)
    spec = op.post(f"/api/v1/projects/{project}/specs", {"title": "E8 規格"}, headers={"Idempotency-Key": idem()}).body
    proposal = {"tasks": [{"key": "A", "title": "E8 A", "capability": "dev", "priority": 1, "requirement_ids": ["REQ-1"], "depends_on": []}]}
    rev = op.post(f"/api/v1/specs/{spec['id']}/revisions", {"content_markdown": "# E8\n\nv1", "proposal": proposal},
                  headers={"Idempotency-Key": idem()}).body
    rev = owner.get(f"/api/v1/spec-revisions/{rev['id']}").body
    ap = owner.post(f"/api/v1/spec-revisions/{rev['id']}/approve", {"decision": "approve", "digest": rev["content_digest"],
                    "expected_version": rev["version"], "reason": "E8"}, headers={"Idempotency-Key": idem()})
    assert ap.status == 200, ap.body
    rev = op.get(f"/api/v1/spec-revisions/{rev['id']}").body
    m = op.post(f"/api/v1/spec-revisions/{rev['id']}/materialize", {"proposal_digest": rev["proposal_digest"], "expected_version": rev["version"]},
                headers={"Idempotency-Key": idem()})
    assert m.status == 200, m.body
    a = m.body["items"][0]
    assert command(op, a["id"], "ready").status == 200
    assert task_of(op, a["id"])["state"] == "READY"
    # the owner starts changing the specification: revision 2 (draft)
    r2 = op.post(f"/api/v1/specs/{spec['id']}/revisions", {"content_markdown": "# E8\n\nv2 changed", "proposal": proposal},
                 headers={"Idempotency-Key": idem()})
    assert r2.status == 201, r2.body
    raw = RawRunner(st, register(tmp_path, "codex-ai02", [project]))
    got = []
    for _ in range(4):
        r = raw.c.post("/api/v1/runner/claim", {"agent_id": raw.agent_id})
        got.append(r.status)
        time.sleep(1)
    assert 200 not in got, f"work bound to a superseded specification revision was dispatched: {got}"
