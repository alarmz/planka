"""PM-5 against the isolated stack. Stage transient GitLab states without a live broker."""
from uuid import uuid4

import pytest
from cc_testkit.dbw import execute
from cc_testkit.fleet import RunnerIdentity, command, held_task, now_iso, ready_task, register
from cc_testkit.stack import Stack, admin, idem

URL = "/api/v1/me/inbox"


@pytest.fixture
def project():
    st = Stack()
    pid = st.seed_board(f"PM5-{idem()}")["project_id"]
    admin("grant", "--username", st.env["CC_OWNER_USERNAME"], "--project-id", pid, "--role", "owner")
    return st, pid, st.engine_as("operator"), st.engine_as("owner")


def inbox(client, suffix=""):
    response = client.get(URL + suffix)
    assert response.status == 200
    return response.body


def keys(client, pid, suffix=""):
    return {i["key"]: i for i in inbox(client, suffix)["items"] if i["project_id"] == pid}


def post(client, url, body):
    response = client.post(url, body, headers={"Idempotency-Key": idem()})
    assert response.status in (200, 201, 202)
    return response.body


def draft(client, pid):
    spec = post(client, f"/api/v1/projects/{pid}/specs", {"title": "規格"})
    return spec["id"], post(client, f"/api/v1/specs/{spec['id']}/revisions", {"content_markdown": "第一版"})


def submitted(client, pid):
    task = post(client, f"/api/v1/projects/{pid}/tasks", {"title": "待核准", "capability": "dev", "acceptance_policy": "s1-default"})
    assert command(client, task["id"], "submit").status == 200
    return client.get(f"/api/v1/tasks/{task['id']}").body["approval_id"]


def fault(pid):
    return execute("""insert into engine.attentions(project_id,dedup_key,severity,message)
                    values (:'pid',gen_random_uuid()::text,'warning','待處理') returning id""", pid=pid)[0]


def merge(pid, tid):
    return execute("""with a as (insert into engine.approvals(project_id,task_id,subject,digest,policy_version)
                    values (:'pid',:'tid','merge:' || :'tid','fixture','fixture') returning id)
                    update engine.tasks set state='MERGE_PENDING', merge_approval_id=a.id from a
                    where tasks.id=:'tid' returning a.id""", pid=pid, tid=tid)[0]


def ask(st, op, pid, tmp_path):
    runner = RunnerIdentity(st, register(tmp_path, "codex-ai02", [pid]))
    task = ready_task(op, pid, "需要回答")
    claim = runner.claim()
    assert claim and claim["envelope"]["task_id"] == task["id"]
    runner.ack(claim)
    url = f"/api/v1/attempts/{claim['attempt_id']}"
    event = {"attempt_id": claim["attempt_id"], "epoch": claim["epoch"], "seq": 1, "kind": "question", "at": now_iso(),
             "data": {"kind": "single", "prompt": "格式？", "options": [{"key": "1", "label": "CSV"}, {"key": "2", "label": "JSON"}]}}
    assert runner.c.post(url + "/events", {"events": [event], "fencing_token": claim["fencing_token"]}).status == 202
    post(runner.c, url + "/finish", {"epoch": claim["epoch"], "fencing_token": claim["fencing_token"], "exit_code": 0,
                                     "head_sha": None, "tree_clear": True, "outcome": "needs_input"})
    path = f"/api/v1/tasks/{task['id']}/questions"
    return path, op.get(path).body["items"][0]


def test_six_sources_and_completion(project, tmp_path):  # PM5-R1 PM5-R4 PM5-R6
    st, pid, op, owner = project
    admin("grant", "--username", st.env["CC_VIEWER_USERNAME"], "--project-id", pid, "--role", "viewer")
    path, question = ask(st, op, pid, tmp_path)
    sid, rev = draft(op, pid)
    aid = submitted(op, pid)
    tid = held_task(op, pid, "放行")["id"]
    mid = merge(pid, held_task(op, pid, "合併")["id"])
    fid = fault(pid)
    common = {f"question:{question['id']}": "question", f"release:{tid}": "release", f"attention:{fid}": "attention"}
    approvals = {f"spec:{rev['id']}": "spec_approval", f"task-approval:{aid}": "task_approval", f"merge:{mid}": "merge_approval"}
    assert question["can_answer"]
    assert {k: i["type"] for k, i in keys(owner, pid).items()} == common | approvals
    assert set(keys(op, pid)) == set(common)
    assert not keys(st.engine_as("viewer"), pid)
    assert set(keys(owner, pid, "?type=approval")) == set(approvals)
    assert keys(owner, pid)[f"spec:{rev['id']}"]["link"] == f"/specs/{sid}"
    before = inbox(owner)["unread_count"]
    post(op, path + f"/{question['id']}/answer", {"selected": ["1"], "expected_version": question["version"]})
    post(owner, f"/api/v1/spec-revisions/{rev['id']}/approve",
         {"decision": "approve", "digest": rev["content_digest"], "expected_version": rev["version"]})
    assert command(op, tid, "ready").status == 200
    post(owner, f"/api/v1/attentions/{fid}/resolve", {"reason": "處理完畢"})
    assert set(keys(owner, pid)) == {f"task-approval:{aid}", f"merge:{mid}"}
    assert inbox(owner)["unread_count"] == before - 4


def test_four_eyes_and_revision(project):  # PM5-R2 PM5-R3
    _, pid, op, owner = project
    draft(owner, pid)
    submitted(owner, pid)
    assert not keys(owner, pid)
    sid, rev = draft(op, pid)
    assert set(keys(owner, pid)) == {f"spec:{rev['id']}"}
    post(owner, f"/api/v1/spec-revisions/{rev['id']}/approve",
         {"decision": "reject", "reason": "修訂", "digest": rev["content_digest"], "expected_version": rev["version"]})
    assert not keys(owner, pid)
    new = post(op, f"/api/v1/specs/{sid}/revisions", {"content_markdown": "第二版"})
    assert set(keys(owner, pid)) == {f"spec:{new['id']}"}


def test_gitlab_pending_window(project):  # PM5-R5
    _, pid, op, owner = project
    tid = held_task(op, pid, "GitLab")["id"]
    execute("update engine.projects set repo_binding='gitlab' where id=:'pid'", pid=pid)
    old = merge(pid, tid)
    post(owner, URL + "/read", {"keys": [f"merge:{old}"], "read": True})
    execute("update engine.approvals set decision='approve', decided_at=now() where id=:'aid'", aid=old)
    assert not keys(owner, pid)
    new = merge(pid, tid)
    assert keys(owner, pid)[f"merge:{new}"]["unread"] is True


def test_personal_marks_and_cleanup(project):  # PM5-R7 PM5-R8
    _, pid, op, owner = project
    fid = fault(pid)
    key = f"attention:{fid}"
    missing = f"release:{uuid4()}"
    assert op.post(URL + "/read", {"keys": [key, missing], "read": True}).status == 404
    assert not execute("select 1 from engine.inbox_reads where item_key in (:'key',:'missing')", key=key, missing=missing)
    post(op, URL + "/read", {"keys": [key], "read": True})
    assert not keys(op, pid)[key]["unread"]
    assert keys(owner, pid)[key]["unread"]
    post(owner, f"/api/v1/attentions/{fid}/resolve", {"reason": "完成"})
    execute("update engine.attentions set state='open', reopened_count=1, last_seen_at=clock_timestamp() where id=:'fid'", fid=fid)
    assert keys(op, pid)[key]["unread"]
    post(op, URL + "/read", {"all": True, "read": True})
    assert inbox(op)["unread_count"] == 0
    post(op, URL + "/read", {"keys": [key], "read": False})
    assert keys(op, pid)[key]["unread"]
    post(op, URL + "/read", {"keys": [key], "read": True})
    post(owner, f"/api/v1/attentions/{fid}/resolve", {"reason": "完成"})
    assert not keys(op, pid)
    assert not execute("select 1 from engine.inbox_reads where item_key=:'key'", key=key)


def test_fleet_scope(project, tmp_path):  # PM5-R9 PM5-R8
    st, pid, op, owner = project
    other = st.seed_board(f"hidden-{idem()}")["project_id"]
    count = inbox(owner)["unread_count"]
    hidden = "attention:" + fault(other)
    assert not keys(owner, other)
    assert inbox(owner)["unread_count"] == count
    assert owner.post(URL + "/read", {"keys": [hidden], "read": True}).status == 404
    agent = register(tmp_path, "codex-ai01", [pid])
    fid = execute("""insert into engine.attentions(agent_id,dedup_key,severity,message)
                     values (:'agent',gen_random_uuid()::text,'warning','Agent') returning id""", agent=agent["agent_id"])[0]
    username = st.env["CC_OPERATOR_USERNAME"]
    existing = execute("""select 1 from engine.user_roles r join engine.users u on u.id=r.user_id
                          where u.username=:'username' and r.role='fleet_admin'""", username=username)
    # a long-lived test stack may have made the owner a fleet_admin: take that away for this check and put it back
    owner_name = st.env["CC_OWNER_USERNAME"]
    owner_was_admin = execute("""delete from engine.user_roles where role='fleet_admin'
                                 and user_id=(select id from engine.users where username=:'username') returning 1""", username=owner_name)
    try:
        admin("grant", "--username", username, "--role", "fleet_admin")
        assert f"attention:{fid}" in keys(op, None)
        assert f"attention:{fid}" not in keys(owner, None)
    finally:
        if not existing:
            execute("""delete from engine.user_roles where role='fleet_admin'
                       and user_id=(select id from engine.users where username=:'username')""", username=username)
        if owner_was_admin:
            admin("grant", "--username", owner_name, "--role", "fleet_admin")
