"""Run serially against a disposable stack with cc_testkit.fake_notion and shared test secrets."""

import hashlib
import json
import os
import time
from pathlib import Path
from uuid import uuid4

import pytest
from cc_testkit.dbw import execute
from cc_testkit.fleet import register
from cc_testkit.http import Client
from cc_testkit.stack import Stack, admin, idem

API = "/api/v1"
GLOBAL = API + "/integrations/notion"
CRED = GLOBAL + "/credential"


@pytest.fixture
def setup():
    s = Stack()
    pid = s.seed_board("N7-" + uuid4().hex[:8])["project_id"]
    name = s.env["CC_OWNER_USERNAME"]
    # the owner identity is no repo_admin on this stack (R4-001, PM8-003): the role is taken back when this fixture added it
    had = "repo_admin" in s.engine_as("owner").get(API + "/me").body["roles"]
    admin("grant", "--username", name, "--role", "owner", "--project-id", pid)
    admin("grant", "--username", name, "--role", "repo_admin")
    owner, op = s.engine_as("owner"), s.engine_as("operator")
    assert owner.get(GLOBAL).body["fake"] is True
    fake = Client(os.environ["CC_NOTION_API_BASE"])
    assert fake.post("/control", {"reset": True}).status == 200
    body = {"key": "ntn_" + uuid4().hex, "password": s.env["CC_OWNER_PASSWORD"]}
    assert owner.req("PUT", CRED, body).status == 200
    try:
        yield owner, op, pid, API + "/projects/" + pid + "/notion", fake, body
    finally:
        owner.req("DELETE", CRED, {"password": body["password"]})
        if not had:
            admin("revoke", "--username", name, "--role", "repo_admin")


def test_credentials(setup):  # N7-R1,R2,R4
    owner, op, _, _, fake, body = setup
    assert op.req("PUT", CRED, body).status == 403
    assert owner.req("PUT", CRED, {**body, "password": uuid4().hex}).status == 403
    status = owner.get(GLOBAL).body
    assert status["status"] == "configured" and status["last4"] == body["key"][-4:] and status["source"] == "database"
    assert owner.post(GLOBAL + "/test").body["status"] == "configured"
    assert body["key"] not in json.dumps([status, owner.req("PUT", CRED, body).body])
    assert execute(
        """create temporary table hits(t text);
        select set_config('test.needle', :'needle', false) is not null;
        do $$ declare t record; begin
          for t in select tablename from pg_tables where schemaname='engine' loop
            execute format('insert into hits select %L where exists(select 1 from engine.%I r where strpos(to_jsonb(r)::text,$1)>0)',
               t.tablename,t.tablename) using current_setting('test.needle');
          end loop;
        end $$; select t from hits""",
        needle=body["key"],
    ) == ["t"]
    # FIX-E6 M6: bytea is hex-escaped in to_jsonb. Check the bytes and effective grants directly.
    assert execute(
        """select position(convert_to(:'needle','UTF8') in ciphertext) from engine.integration_secrets where integration='notion';
        select has_any_column_privilege('cc_engine_ro','engine.integration_secrets','SELECT')""",
        needle=body["key"],
    ) == ["0", "f"]
    path = Path(os.environ["CC_SECRETS_DIR"]) / "notion/token"
    path.parent.mkdir(exist_ok=True)
    file_value = uuid4().hex
    with path.open("x") as f:
        path.chmod(0o640)
        f.write(file_value)
    try:
        status = owner.get(GLOBAL).body
        assert status["source"] == "file" and status["status"] == "configured" and status["last4"] == file_value[-4:]
        assert fake.post("/control", {"reset": True, "require_sha256": hashlib.sha256(file_value.encode()).hexdigest()}).status == 200
        assert owner.post(GLOBAL + "/test").body["status"] == "configured"
        assert fake.get("/calls").body[-1]["path"] == "/v1/users/me"
        denied = owner.req("DELETE", CRED, {"password": body["password"]})  # FIX-E6 m6
        assert denied.status == 409 and "file" in denied.body["message"].lower()
    finally:
        path.unlink()
    assert owner.get(GLOBAL).body["source"] == "database"
    assert owner.post(GLOBAL + "/test").body["status"] == "invalid"


def configure(setup):  # N7-R5,R12
    owner, op, _, url, _, _ = setup
    assert owner.get(url).body["auto"] == []
    target = owner.get(url + "/destinations").body["items"][0]
    body = {"destination": target["id"], "kind": target["kind"], "auto": [], "enabled": True, "expected_version": 0}
    assert op.req("PUT", url, body).status == 403
    denied = owner.req("PUT", url, {**body, "destination": str(uuid4())})
    assert denied.status == 409 and "share" in denied.body["message"].lower()
    assert owner.req("PUT", url, body).status == 200
    assert owner.req("PUT", url, body).status == 409
    return {**body, "expected_version": 1}


def approved(setup):
    owner, op, pid, url, _, _ = setup
    spec = op.post(f"{API}/projects/{pid}/specs", {"title": "N7"}).body["id"]
    rev = op.post(f"{API}/specs/{spec}/revisions", {"content_markdown": "approved text"}).body
    assert (
        owner.post(
            f"{API}/spec-revisions/{rev['id']}/approve", {"decision": "approve", "digest": rev["content_digest"], "expected_version": rev["version"]}
        ).status
        == 200
    )
    return url + "/spec/" + rev["id"]


def submit(client, path, body):
    return client.post(path + "/archive", body, headers={"Idempotency-Key": idem()})


def wait(owner, path, state):
    for _ in range(160):
        data = owner.get(path).body
        if data.get("state") == state:
            return data
        time.sleep(0.25)
    pytest.fail("archive did not reach " + state)


def test_preview_update_and_auto(setup):  # N7-R5,R6,R10,R11,R12
    owner, op, pid, url, fake, body = setup
    config = configure(setup)
    path = approved(setup)
    assert submit(owner, path, {}).status == 409
    preview = owner.post(path + "/preview").body
    confirm = {"confirm": preview["digest"]}
    assert submit(op, path, confirm).status == 409
    assert submit(owner, path, confirm).status == 200
    done = wait(owner, path, "done")
    assert done["url"] and done["archived_at"]
    calls = fake.get("/calls").body
    assert calls[-1]["body"] == {"properties": preview["properties"], "parent": preview["parent"], "children": preview["batches"][0]}
    assert "approved text" in json.dumps(calls[-1])
    assert submit(op, path, {}).body["state"] == "done"
    assert fake.get("/calls").body == calls
    execute("update engine.specs set title='Updated' where project_id=:'pid'", pid=pid)
    assert op.post(path + "/preview").status == 200
    execute("update engine.notion_previews set stamp='2000-01-01' where project_id=:'pid'", pid=pid)
    assert submit(op, path, {}).body["state"] == "pending"
    assert execute("select stamp::timestamptz > now()-interval '1 minute' from engine.notion_archives where project_id=:'pid'", pid=pid) == ["t"]  # m7
    assert wait(owner, path, "done")["url"] == done["url"]
    assert sum(c["path"] == "/v1/pages" for c in fake.get("/calls").body) == 1
    since = "select since from engine.notion_settings where project_id=:'pid'"
    started = execute(since, pid=pid)
    assert owner.req("PUT", url, {**config, "auto": ["spec"]}).status == 200
    assert execute(since, pid=pid) == started  # FIX-E6 m2
    wait(owner, approved(setup), "done")
    # FIX-E6 m1: even a non-DONE transition must be covered by the next scan.
    event = execute(
        """insert into engine.outbox(project_id,aggregate_id,aggregate_version,type,payload)
        values(:'pid',gen_random_uuid(),1,'task.transitioned','{"to":"READY"}') returning event_id""", pid=pid,
    )[0]
    for _ in range(40):
        if execute(
            """select 1 from engine.notion_settings s join engine.outbox o using(project_id)
            where o.event_id=:'event' and s.cursor_seq>=o.stream_seq""", event=event,
        ) == ["1"]:
            break
        time.sleep(0.25)
    else:
        pytest.fail("cursor did not advance past an unrelated event")
    assert owner.req("PUT", url, {**config, "expected_version": 2, "enabled": False}).status == 200
    assert execute(since, pid=pid) == started
    count = len(fake.get("/calls").body)
    disabled = approved(setup)
    time.sleep(3)
    assert owner.get(disabled).body["state"] is None and len(fake.get("/calls").body) == count
    assert owner.req("PUT", url, {**config, "expected_version": 3, "auto": ["spec"]}).status == 200
    assert execute(since, pid=pid) != started
    assert owner.req("DELETE", CRED, {"password": body["password"]}).status == 200
    count = len(fake.get("/calls").body)
    removed = approved(setup)
    time.sleep(3)
    assert owner.get(removed).body["state"] is None and len(fake.get("/calls").body) == count


def test_failure_then_resend(setup):  # N7-R9
    owner, _, pid, _, fake, _ = setup
    configure(setup)
    path = approved(setup)
    preview = owner.post(path + "/preview").body
    fake.post("/control", {"failures": [429, 503, "timeout"] + [503] * 5})
    assert submit(owner, path, {"confirm": preview["digest"]}).status == 200
    approved(setup)
    for _ in range(160):
        if owner.get(path).body["state"] == "failed":
            break
        execute("update engine.notion_archives set next_at=now() where project_id=:'pid' and lease_until is null", pid=pid)
        time.sleep(0.25)
    assert owner.get(path).body["attempts"] == 8
    assert execute("select count(*) from engine.attentions where project_id=:'pid' and dedup_key like 'notion:%'", pid=pid) == ["1"]
    assert submit(owner, path, {}).status == 200
    wait(owner, path, "done")
    assert execute("select state from engine.attentions where dedup_key=:'key'", key=f"notion:{pid}:spec:{path.split('/')[-1]}") == ["resolved"]  # m5


def test_permanent_failures(setup):  # N7-R9,R12 FIX-E6 m4
    owner, _, _, _, fake, _ = setup
    configure(setup)
    path = approved(setup)
    confirm = {"confirm": owner.post(path + "/preview").body["digest"]}
    for status in (400, 403, 404, 401):
        assert fake.post("/control", {"failures": [status]}).status == 200
        assert submit(owner, path, confirm).status == 200
        confirm = {}
        failed = wait(owner, path, "failed")
        assert failed["attempts"] == 1 and failed["last_error"]
        assert owner.get(GLOBAL).body["status"] == ("invalid" if status == 401 else "configured")


def seed_doc(pid, kind):
    doc = str(uuid4())
    if kind == "task":
        execute(
            """insert into engine.tasks(id,project_id,title,state,capability,acceptance_policy)
             values(:'doc',:'pid','Done task','DONE','dev','s1-default');
             insert into engine.outbox(project_id,aggregate_id,aggregate_version,type,payload)
             values(:'pid',:'doc',1,'task.transitioned','{"to":"DONE"}')""",
            pid=pid,
            doc=doc,
        )
    elif kind == "run":
        execute(
            """insert into engine.test_runs(run_id,stage,commit_sha,status,case_ids,manifest_sha256,manifest)
             values(:'doc','N7','sha','PASS','{N7}','digest','{"log":"omit-me"}');
             insert into engine.test_results(run_id,case_id,status,commit_sha) values(:'doc','N7','PASS','sha');
             insert into engine.test_run_links(run_id,project_id) values(:'doc',:'pid')""",
            pid=pid,
            doc=doc,
        )
    else:
        doc = "ADR-0021-manual-agent-assignment.md"
    return doc


def test_consent_by_kind_and_events(setup):  # N7-R8,R10,R11
    owner, _, pid, url, fake, _ = setup
    config = configure(setup)
    for kind in ("task", "run", "adr"):
        path = url + "/" + kind + "/" + seed_doc(pid, kind)
        assert submit(owner, path, {}).status == 409
        preview = owner.post(path + "/preview").body
        assert "omit-me" not in json.dumps(preview)
        assert submit(owner, path, {}).status == 409
        assert submit(owner, path, {"confirm": preview["digest"]}).status == 200
        wait(owner, path, "done")
        assert fake.get("/calls").body[-1]["body"]["children"] == preview["batches"][0]
    assert owner.req("PUT", url, {**config, "auto": ["task", "run"]}).status == 200
    for kind in ("task", "run"):
        wait(owner, url + "/" + kind + "/" + seed_doc(pid, kind), "done")


def test_database_schema_and_delivery(setup):  # N7-R5,R6,R10 FIX-E6 M4
    owner, _, pid, url, fake, _ = setup
    target = next(item for item in owner.get(url + "/destinations").body["items"] if item["kind"] == "database")
    body = {"destination": target["id"], "kind": "database", "auto": [], "enabled": True, "expected_version": 0}
    wrong = {"Name": {"type": "title"}, "類型": {"type": "number"}}
    assert fake.post("/control", {"properties": wrong}).status == 200
    rejected = owner.req("PUT", url, body)
    assert rejected.status == 409
    for name in ("類型", "專案", "版本", "狀態", "Command Center", "歸檔時間", "rich_text", "url", "date"):
        assert name in rejected.body["message"]
    assert owner.get(url).body["version"] == 0
    assert all(call["method"] == "GET" or call["path"] == "/v1/search" for call in fake.get("/calls").body)
    assert fake.post("/control", {"reset": True}).status == 200
    assert owner.req("PUT", url, body).status == 200
    assert any(call["method"] == "GET" and call["path"] == "/v1/databases/" + target["id"] for call in fake.get("/calls").body)
    path = approved(setup)
    preview = owner.post(path + "/preview").body
    assert preview["properties"]["Name"]["title"][0]["text"]["content"] == "N7"
    assert submit(owner, path, {"confirm": preview["digest"]}).status == 200
    wait(owner, path, "done")
    sent = next(call for call in fake.get("/calls").body if call["path"] == "/v1/pages")
    assert sent["body"]["properties"] == preview["properties"]
    assert sent["body"]["parent"] == {"database_id": target["id"]}


def test_agent_denied_every_route(tmp_path):  # FIX-E6 m11, contract §3.1
    stack = Stack()
    pid = stack.seed_board("N7-" + uuid4().hex[:8])["project_id"]
    agent = stack.runner(register(tmp_path, "codex-ai01", [pid])["token_file"])
    project = f"{API}/projects/{pid}/notion"
    doc = project + "/spec/" + str(uuid4())
    settings = {"expected_version": 0, "destination": str(uuid4()), "kind": "page", "enabled": True, "auto": []}
    for method, path, data in (
        ("GET", GLOBAL, None),
        ("PUT", CRED, {"key": uuid4().hex, "password": uuid4().hex}),
        ("DELETE", CRED, {"password": uuid4().hex}),
        ("POST", GLOBAL + "/test", None),
        ("GET", project, None),
        ("PUT", project, settings),
        ("GET", project + "/destinations", None),
        ("GET", project + "/adrs", None),
        ("GET", doc, None),
        ("POST", doc + "/preview", {}),
        ("POST", doc + "/archive", {}),
    ):
        response = agent.req(method, path, data, headers={"Idempotency-Key": idem()})
        assert response.status in (401, 403), (method, path, response.status)
