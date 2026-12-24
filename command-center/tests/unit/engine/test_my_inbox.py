"""Exercise the inbox selection against a tiny in-memory relational fixture."""
import sqlite3

import pytest


@pytest.fixture
def db():
    with sqlite3.connect(":memory:") as conn:
        conn.row_factory = sqlite3.Row
        conn.executescript("""
        attach ':memory:' as engine;
        create table engine.outbox(aggregate_id, type, payload, created_at);
        create table engine.projects(id, name);
        create table engine.project_grants(project_id, user_id, role);
        create table engine.tasks(id, project_id, title, state, created_by, approval_id, merge_approval_id, updated_at);
        create table engine.task_questions(id, task_id, state, requires_owner, asked_at);
        create table engine.specs(id, project_id, title);
        create table engine.spec_revisions(id, spec_id, revision, status, created_by, created_at);
        create table engine.approvals(id, subject, decision, created_at);
        create table engine.attentions(id, project_id, task_id, agent_id, kind, state, message, created_at, last_seen_at, reopened_count);
        create table engine.inbox_reads(user_id, item_key, read_at);
        insert into engine.projects values ('p','Project');
        insert into engine.project_grants values ('p','o','owner'),('p','op','operator'),('p','v','viewer');
        insert into engine.tasks values ('q','p','Q','NEEDS_ATTENTION','op',null,null,1),
          ('t','p','T','WAIT_APPROVAL','op','a',null,2),('r','p','R','HOLD','op','b',null,3),
          ('m','p','M','MERGE_PENDING','op','b','c',4);
        insert into engine.task_questions values ('x','q','open',0,6);
        insert into engine.approvals values ('a','task:t','pending',2),('b','task:r','approve',3),('c','merge:m','pending',4);
        insert into engine.specs values ('s','p','S');
        insert into engine.spec_revisions values ('d','s',1,'draft','op',5);
        insert into engine.attentions values ('f','p',null,null,'fault','acked','F',1,2,0),
          ('dup','p','q',null,'question','open','Q',6,6,0);
        """)
        yield conn


def items(db, user="o", admin=False):
    from cc_engine.domain.my_inbox import ITEMS
    rows = db.execute(ITEMS.replace("%(uid)s", ":uid").replace("%(admin)s", ":admin"), {"uid": user, "admin": admin})
    return {row["item_key"]: row for row in rows}


def test_roles(db):  # PM5-R1
    assert list(items(db)) == ["question:x", "spec:d", "merge:c", "release:r", "task-approval:a", "attention:f"]
    assert list(items(db, "op")) == ["question:x", "release:r", "attention:f"]
    assert not items(db, "v")
    db.execute("update engine.task_questions set requires_owner=1")
    assert "question:x" not in items(db, "op")


def test_author(db):  # PM5-R2
    db.execute("update engine.project_grants set role='owner' where user_id='op'")
    assert list(items(db, "op")) == ["question:x", "merge:c", "release:r", "attention:f"]


def test_latest(db):  # PM5-R3
    db.execute("insert into engine.approvals values ('j','spec_revision:d','reject',7)")
    assert "spec:d" not in items(db)
    db.execute("insert into engine.spec_revisions values ('e','s',2,'draft','op',8)")
    assert "spec:e" in items(db)
    db.execute("update engine.approvals set decision='approve' where id='j'")
    assert "spec:d" not in items(db)


def test_question(db):  # PM5-R4
    assert [k for k, r in items(db).items() if r["task_id"] == "q"] == ["question:x"]


def test_merge(db):  # PM5-R5
    db.execute("update engine.approvals set decision='approve' where id='c'")
    assert "merge:c" not in items(db)
    db.execute("insert into engine.approvals values ('z','merge:m','pending',7)")
    db.execute("update engine.tasks set merge_approval_id='z' where id='m'")
    assert items(db)["merge:z"]["unread"]


def test_done(db):  # PM5-R6
    db.executescript("""update engine.task_questions set state='answered';
    update engine.tasks set state='READY' where id in ('t','r');
    update engine.attentions set state='resolved';""")
    assert list(items(db)) == ["spec:d", "merge:c"]


def test_read(db):  # PM5-R7
    db.execute("insert into engine.inbox_reads values ('o','attention:f',1)")
    assert not items(db)["attention:f"]["unread"]
    assert items(db, "op")["attention:f"]["unread"]
    db.execute("update engine.attentions set reopened_count=1")
    assert items(db)["attention:f"]["unread"]


def test_scope(db):  # PM5-R9
    db.execute("insert into engine.attentions values ('agent',null,'q','g','fault','open','agent',7,7,0)")
    assert "attention:agent" not in items(db)
    assert not items(db, "other")
    visible = items(db, "other", True)
    assert list(visible) == ["attention:agent"]
    assert visible["attention:agent"]["task_id"] is None


def test_reject_entire_batch(db):  # PM5-R8
    from cc_engine.domain.errors import ApiError
    from cc_engine.domain.my_inbox import select_keys

    visible = items(db, "op")
    with pytest.raises(ApiError) as exc:
        select_keys(visible, ["release:r", "merge:c"])
    assert exc.value.status == 404
    assert set(select_keys(visible, None)) == set(visible)
    assert select_keys(visible, ["release:r", "release:r"]) == {"release:r"}


def test_filtered_page():  # PM5-R1 PM5-R6 PM5-R7 PM5-R9
    from datetime import UTC, datetime

    from cc_engine.domain.my_inbox import page

    row = dict(type="question", title="Q", project_id="p", project_name="P", task_id="t", since=datetime(2026, 1, 1, tzinfo=UTC),
               unread=True, link="/tasks/t")
    rows = [dict(row, item_key=f"question:{i}") for i in range(201)]
    rows.append(dict(row, item_key="merge:a", type="merge_approval"))
    result = page(rows, None)
    assert len(result["items"]) == 200 and result["unread_count"] == 202
    filtered = page(rows, "approval")
    assert filtered["unread_count"] == 1
    assert filtered["items"] == [{"key": "merge:a", "type": "merge_approval", "title": "Q", "project_id": "p", "project_name": "P",
                                  "task_id": "t", "since": "2026-01-01T00:00:00.000Z", "unread": True, "link": "/tasks/t"}]


def test_assignment_does_not_restart_release_wait(db):  # PM5-R7
    db.executescript("""
        insert into engine.outbox values ('r','task.transitioned','{"to":"HOLD"}',3);
        insert into engine.inbox_reads values ('o','release:r',4);
        update engine.tasks set updated_at=5 where id='r';
    """)
    assert not items(db)["release:r"]["unread"]
    db.execute("""insert into engine.outbox values ('r','task.transitioned','{"to":"HOLD"}',6)""")
    assert items(db)["release:r"]["unread"]


@pytest.mark.parametrize("user", ["o", "op", "v", "other"])
def test_agent_fault_with_project(db, user):  # PM5-R1 PM5-R9 FIX-W2 M1/T3
    db.execute("insert into engine.attentions values ('mixed','p','t','g','fault','open','Agent',7,7,0)")
    key = "attention:mixed"
    assert key not in items(db, user)
    fault = items(db, user, True)[key]
    assert fault["unread"]
    if user == "other":
        assert fault["project_id"] is fault["project_name"] is fault["task_id"] is None
        assert fault["link"] == "/agents"
    elif user in ("o", "op"):
        assert fault["project_id"] == "p" and fault["link"] == "/tasks/t"
