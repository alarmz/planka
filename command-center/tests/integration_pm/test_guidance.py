import subprocess
import time
from uuid import uuid4

import pytest
from cc_testkit.dbw import execute
from cc_testkit.fleet import RunnerIdentity, command, held_task, register, runner_ctl
from cc_testkit.stack import ROOT, Stack, admin


def seed(stack):
    pid = stack.seed_board(f"PM9-{uuid4().hex[:8]}")["project_id"]
    admin("grant", "--username", stack.env["CC_OWNER_USERNAME"], "--project-id", pid, "--role", "owner")
    return pid


@pytest.fixture
def project():
    stack = Stack()
    pid = seed(stack)
    return stack, stack.engine_as("owner"), pid, f"/api/v1/projects/{pid}/guidance"


def save(client, url, content, base=0):
    return client.req("PUT", url, {"content": content, "base_revision": base})


def test_history_and_audit(project):  # PM9-R1
    stack, owner, pid, url = project
    initial = owner.get(url).body
    assert initial["revision"] == 0 and initial["history"] == [] and initial["can_edit"]
    for n, content in enumerate(["first", "second"], 1):
        assert save(owner, url, content, n - 1).status == 200
        data = owner.get(url).body
        assert (data["revision"], data["content"]) == (n, content)
        assert data["updated_by"] == stack.env["CC_OWNER_USERNAME"] and data["updated_at"]
        assert data["history"][0] == {k: data[k] for k in ("revision", "updated_by", "updated_at")}
        assert execute("""select count(*) from engine.audit where action='project.guidance_update'
                          and object=:'obj' and actor=:'actor' and result='ok'""",
                       obj=f"project:{pid}", actor=f"user:{data['updated_by']}") == [str(n)]
    assert [h["revision"] for h in data["history"]] == [2, 1]
    assert owner.get(url + "/1").body["content"] == "first"
    assert owner.get(url + "/3").status == 404


def test_permissions(project):  # PM9-R2
    stack, owner, pid, url = project
    assert save(owner, url, "visible").status == 200
    viewer = stack.engine_as("viewer")
    for path in (url, url + "/1"):
        assert viewer.get(path).status == 404
    assert save(viewer, url, "denied", 1).status == 404
    admin("grant", "--username", stack.env["CC_VIEWER_USERNAME"], "--project-id", pid, "--role", "viewer")
    for client in (viewer, stack.engine_as("operator")):
        assert client.get(url).body["can_edit"] is False
        assert client.get(url + "/1").body["content"] == "visible"
        assert save(client, url, "denied", 1).status == 403


def test_stale(project):  # PM9-R3
    _, owner, _, url = project
    assert save(owner, url, "first").status == 200
    before = owner.get(url).body
    assert save(owner, url, "stale").status == 409
    assert owner.get(url).body == before


def test_limit_and_clear(project):  # PM9-R4
    _, owner, _, url = project
    assert save(owner, url, "字" * 4001).status == 400
    assert save(owner, url, "字" * 4000).status == 200
    assert save(owner, url, "", 1).status == 200
    data = owner.get(url).body
    assert data["content"] == "" and data["revision"] == 2


@pytest.mark.parametrize(("other", "expected", "clear"), [
    (False, {"revision": 2, "content": "A2"}, None),
    (True, {"revision": 1, "content": "B1"}, None),
    (True, None, None),
    (False, None, ""),
    (False, None, " \t\n　"),
])
def test_claim_snapshot_and_isolation(project, tmp_path, other, expected, clear):  # PM9-R5, PM9-R6
    stack, owner, pid, url = project
    op = stack.engine_as("operator")
    assert save(owner, url, "A1").status == 200
    if other:
        pid = seed(stack)
        url = f"/api/v1/projects/{pid}/guidance"
    runner = RunnerIdentity(stack, register(tmp_path, "codex-ai01", [pid]))
    task = held_task(op, pid, "snapshot")["id"]
    if clear is not None:
        assert save(owner, url, clear, 1).status == 200
    if expected:
        assert save(owner, url, "B1" if other else "A2", 0 if other else 1).status == 200
    assert command(op, task, "ready").status == 200
    claim = runner.claim()
    assert claim is not None
    revision = expected["revision"] if expected else None
    attempts = op.get(f"/api/v1/tasks/{task}/attempts").body["items"]
    assert attempts[0]["id"] == claim["attempt_id"]
    assert attempts[0]["guidance_revision"] == revision
    assert save(owner, url, "later", 2 if clear is not None else revision or 0).status == 200
    again = runner.claim()
    assert again is not None
    assert again["attempt_id"] == claim["attempt_id"]
    runner.ack(again)
    response = runner.c.post(f"/api/v1/attempts/{again['attempt_id']}/instructions",
                             {k: again[k] for k in ("epoch", "fencing_token")})
    assert response.status == 200
    assert response.body["guidance"] == expected
    assert runner.finish(again, exit_code=1).status == 200


def test_fake_provider(project, tmp_path):  # PM9-R5
    stack, owner, pid, url = project
    op = stack.engine_as("operator")
    admin("repo-bind", "--project-id", pid)
    agent = register(tmp_path, "codex-ai01", [pid])
    task = held_task(op, pid, "fake")["id"]
    assert save(owner, url, "fake guidance").status == 200
    assert command(op, task, "ready").status == 200
    args = ("--agent-id", agent["agent_id"])
    runner_ctl("start", *args, "--token-file", str(agent["token_file"]), "--scenario", "success", "--dialect", "codex")
    try:
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            attempts = op.get(f"/api/v1/tasks/{task}/attempts").body["items"]
            if attempts and attempts[0]["state"] == "succeeded":
                assert attempts[0]["guidance_revision"] == 1
                return
            time.sleep(0.25)
        pytest.fail("fake dev attempt did not succeed")
    finally:
        runner_ctl("stop", *args)


def test_scheduler_snapshot_before_delivery(project, tmp_path):  # PM9-R5, FIX-W3 M1
    stack, owner, pid, url = project
    op = stack.engine_as("operator")
    runner = RunnerIdentity(stack, register(tmp_path, "codex-ai01", [pid]))
    task = held_task(op, pid, "scheduler snapshot")["id"]
    assert save(owner, url, "at lease").status == 200
    assert command(op, task, "ready").status == 200
    subprocess.run(["bash", str(ROOT / "scripts/engine-ctl.sh"), "scheduler-tick", "--instance", "pm9"],
                   cwd=ROOT, check=True, timeout=60, capture_output=True)
    attempts = op.get(f"/api/v1/tasks/{task}/attempts").body["items"]
    assert len(attempts) == 1
    assert attempts[0]["guidance_revision"] == 1
    assert save(owner, url, "after lease", 1).status == 200
    claim = runner.claim()
    assert claim is not None and claim["attempt_id"] == attempts[0]["id"]
    runner.ack(claim)
    response = runner.c.post(f"/api/v1/attempts/{claim['attempt_id']}/instructions",
                             {k: claim[k] for k in ("epoch", "fencing_token")})
    assert response.status == 200
    assert response.body["guidance"] == {"revision": 1, "content": "at lease"}
    assert runner.finish(claim, exit_code=1).status == 200
