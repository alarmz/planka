"""G7, isolated stack. No live model."""
from uuid import uuid4

import pytest
from cc_testkit.dbw import execute
from cc_testkit.fleet import RunnerIdentity, now_iso, ready_task, register
from cc_testkit.stack import Stack, admin, idem

P = "/api/v1/proposals"


def post(client, path, body):
    return client.post(path, body, headers={"Idempotency-Key": idem()})


def doc():
    return {"name": "G7", "content_markdown": "# First", "proposal": {"tasks": [
        {"key": k, "title": k, "priority": 1, "capability": "dev", "requirement_ids": ["R1"], "depends_on": deps}
        for k, deps in [("a", []), ("b", ["a"])]
    ]}}


@pytest.fixture
def env(tmp_path):
    s = Stack()
    pid = s.seed_board(f"G7-{uuid4().hex[:8]}")["project_id"]
    admin("grant", "--username", s.env["CC_OWNER_USERNAME"], "--project-id", pid, "--role", "owner")
    runner = RunnerIdentity(s, register(tmp_path, "codex-ai01", [pid], ("plan",)))
    return s, pid, s.engine_as("owner"), s.engine_as("operator"), runner


def submit(owner, **extra):
    r = post(owner, P, {"idea": "Build it", **extra})
    assert r.status == 201 and r.body["status"] == "planning"
    return r.body["id"]


def run(runner, pid, result):
    cl = runner.claim()
    assert cl and cl["envelope"]["stage_kind"] == "plan" and cl["envelope"]["proposal_id"] == pid
    runner.ack(cl)
    path = f"/api/v1/attempts/{cl['attempt_id']}"
    fence = {k: cl[k] for k in ("epoch", "fencing_token")}
    instr = runner.c.post(path + "/instructions", fence)
    assert instr.status == 200
    r = post(runner.c, path + "/finish", {**fence, "exit_code": 0, "head_sha": None, "findings": [result]})
    assert r.status == 200
    return instr.body


def read(client, pid):
    r = client.get(f"{P}/{pid}")
    assert r.status == 200
    return r.body


def test_creation(env, tmp_path):  # G7-R1/R2/R4/R6/R7/R13
    s, project, owner, op, runner = env
    viewer = s.engine_as("viewer")
    assert post(viewer, P, {"idea": "no"}).status == 403
    owner_id = execute("select id from engine.users where username=:'u'", u=s.env["CC_OWNER_USERNAME"])[0]
    username = s.env["CC_OPERATOR_USERNAME"]
    added = execute("""insert into engine.user_roles(user_id,role) select id,'project_creator' from engine.users where username=:'u'
                       on conflict do nothing returning user_id""", u=username)
    try:
        pid = submit(op, owner_id=owner_id)
        assert all(x["id"] != pid for x in viewer.get(P).body["items"])
        assert viewer.get(f"{P}/{pid}").status == 404
        extra = execute("""insert into engine.user_roles(user_id,role) select id,'project_creator' from engine.users where username=:'u'
                           returning user_id""", u=s.env["CC_VIEWER_USERNAME"])
        try:
            assert pid in [x["id"] for x in viewer.get(P).body["items"]]
        finally:
            execute("delete from engine.user_roles where role='project_creator' and user_id=:'id'", id=extra[0])
        for c in (owner, op):
            assert pid in [x["id"] for x in c.get(P).body["items"]]
        assert RunnerIdentity(s, register(tmp_path, "claude-ai02", [project])).claim() is None
        run(runner, pid, doc())
        p = read(owner, pid)
        assert p["status"] == "awaiting_owner" and p["document"] == doc()
        path = f"{P}/{pid}/create"
        b = {"expected_version": p["version"]}
        assert post(op, path, b).status == 403
        for route in (path, f"{P}/{pid}/accept"):
            assert post(runner.c, route, b).status in (401, 403)
        result = post(owner, path, b)
        assert result.status == 200
        created = result.body
        assert post(owner, path, b).body == created
        new = created["project_id"]
        assert execute("select count(*) from engine.board_bindings where project_id=:'p'", p=new) == ["1"]
        for role, user in [("operator", username), ("owner", s.env["CC_OWNER_USERNAME"])]:
            assert execute("""select role from engine.project_grants g join engine.users u on u.id=g.user_id
                              where g.project_id=:'p' and u.username=:'u'""", p=new, u=user) == [role]
        rev = "/api/v1/spec-revisions/" + created["revision_id"]
        r = owner.get(rev).body
        assert r["author_kind"] == "agent" and r["author_agent_id"] == runner.agent["agent_id"] and r["status"] == "draft"
        approve = {"decision": "approve", "digest": r["content_digest"], "expected_version": r["version"]}
        mat = {"proposal_digest": r["proposal_digest"]}
        assert post(runner.c, rev + "/approve", approve).status in (401, 403)
        assert post(runner.c, rev + "/materialize", mat).status in (401, 403)
        assert post(owner, rev + "/materialize", mat).status == 409
        assert execute("select count(*) from engine.tasks where project_id=:'p'", p=new) == ["0"]
        assert post(owner, rev + "/approve", approve).status == 200
    finally:
        if added:
            execute("delete from engine.user_roles where role='project_creator' and user_id=:'id'", id=added[0])


def test_retry(env):  # G7-R3/R5
    _, _, owner, _, runner = env
    pid = submit(owner)
    run(runner, pid, doc())
    b = {"expected_version": read(owner, pid)["version"], "feedback": "change focus"}
    assert post(owner, f"{P}/{pid}/return", b).body["status"] == "planning"
    assert post(owner, f"{P}/{pid}/return", b).status == 409
    bad = doc()
    bad["proposal"]["tasks"][0]["depends_on"] = ["b"]
    for n, result in enumerate((bad, {}, bad)):
        assert run(runner, pid, result)["feedback"] == "change focus"
        assert read(owner, pid)["status"] == ("failed" if n == 2 else "planning")
    assert execute("select count(*) from engine.attentions where dedup_key=:'k'", k=f"planning:{pid}") == ["1"]


def test_draft(env, tmp_path):  # G7-R8
    s, project, owner, op, runner = env
    spec = post(op, f"/api/v1/projects/{project}/specs", {"title": "old"}).body
    path = "/api/v1/specs/" + spec["id"]
    old = post(op, path + "/revisions", {"content_markdown": "old"}).body
    rev = "/api/v1/spec-revisions/" + old["id"]
    assert post(owner, rev + "/approve", {"decision": "approve", "digest": old["content_digest"], "expected_version": old["version"]}).status == 200
    task = ready_task(op, project, "in progress")
    dev = RunnerIdentity(s, register(tmp_path, "claude-ai01", [project]))
    cl = dev.claim()
    dev.ack(cl)
    assert post(op, path + "/messages", {"body_markdown": "keep this"}).status == 201
    p = post(op, f"/api/v1/projects/{project}/spec-drafts", {"note": "expand", "spec_id": spec["id"]}).body
    instr = run(runner, p["id"], doc())
    assert "keep this" in instr["messages"] and instr["spec"]["content_markdown"] == "old"
    new = op.get("/api/v1/spec-revisions/" + read(op, p["id"])["revision_id"]).body
    assert new["revision"] == 2 and new["author_kind"] == "agent" and new["status"] == "draft"
    assert owner.get(rev).body["status"] == "approved"
    assert op.get("/api/v1/tasks/" + task["id"]).body["state"] == "RUNNING"
    dev.finish(cl)


def test_initiative(env, tmp_path):  # G7-R9
    s, project, owner, op, runner = env
    ready_task(op, project, "initiative")
    dev = RunnerIdentity(s, register(tmp_path, "claude-ai01", [project]))
    cl = dev.claim()
    dev.ack(cl)
    for n in range(3):
        ev = {"kind": "proposal", "at": now_iso(), "epoch": cl["epoch"], "attempt_id": cl["attempt_id"], "seq": n + 1, "data": {"idea": f"next {n}"}}
        r = dev.c.post(f"/api/v1/attempts/{cl['attempt_id']}/proposals", {"event": ev, "fencing_token": cl["fencing_token"]})
        assert r.status == (409 if n == 2 else 202)
    assert runner.claim() is None
    items = [p for p in owner.get(P).body["items"] if p["origin_agent_id"] == dev.agent["agent_id"]]
    assert len(items) == 2
    for p in items:
        assert p["status"] == "pending"
        assert post(owner, f"{P}/{p['id']}/accept", {"expected_version": p["version"]}).body["status"] == "planning"
        run(runner, p["id"], doc())
    dev.finish(cl)


def test_question_and_lease(env):  # G7-R2/R5, ADR-0022 §2.4
    _, _, owner, _, runner = env
    key = {"Idempotency-Key": idem()}
    body = {"idea": "clarify"}
    first = owner.post(P, body, headers=key)
    assert first.status == 201 and owner.post(P, body, headers=key).body == first.body
    pid = first.body["id"]
    cl = runner.claim()
    assert cl["envelope"]["proposal_id"] == pid and "allowed_ref" not in cl["envelope"]
    runner.ack(cl)
    path = f"/api/v1/attempts/{cl['attempt_id']}"
    fence = {k: cl[k] for k in ("epoch", "fencing_token")}
    assert runner.c.post(path + "/heartbeat", {**fence, "seq": 1}).status == 200
    assert runner.c.post(path + "/instructions", {**fence, "epoch": cl["epoch"] + 1}).status == 409
    q = {"kind": "text", "prompt": "Scope?"}
    ev = {"kind": "question", "at": now_iso(), "epoch": cl["epoch"], "attempt_id": cl["attempt_id"], "seq": 1, "data": q}
    assert runner.c.post(path + "/events", {"events": [ev], "fencing_token": cl["fencing_token"]}).status == 202
    assert post(runner.c, path + "/finish", {**fence, "exit_code": 0, "head_sha": None, "outcome": "needs_input"}).status == 200
    p = read(owner, pid)
    assert p["question"] == q and p["status"] == "needs_input" and runner.claim() is None
    assert post(owner, f"{P}/{pid}/answer", {"expected_version": p["version"], "text": "small"}).status == 200
    assert run(runner, pid, doc())["answers"][0]["text"] == "small"
