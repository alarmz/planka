import json
import sqlite3
from http.client import IncompleteRead
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from cc_engine.domain import board_factory, users
from cc_engine.domain.errors import ApiError
from psycopg.types.json import Jsonb


class Database(sqlite3.Connection):
    """Run the actual insert and replay queries, translating PostgreSQL parameters."""
    def execute(self, sql, args=()):
        return super().execute(sql.replace("%s", "?"), [json.dumps(x.obj) if isinstance(x, Jsonb) else x for x in args])


def database():
    db = sqlite3.connect(":memory:", factory=Database)
    db.row_factory = sqlite3.Row
    db.create_function("hashtextextended", 2, lambda k, n: 1)
    db.create_function("pg_advisory_xact_lock", 1, lambda k: None)
    db.executescript("""
    attach database ':memory:' as engine;
    create table engine.projects(id text default 'p',name,planka_project_id,creation_key unique);
    create table engine.board_creation(creation_key text primary key,marker text default 'unique',planka_project_id,board_id);
    create table engine.board_bindings(project_id,board_id,list_mapping);
    create table engine.project_grants(project_id,user_id,role);
    create table engine.audit(actor,action,object,result,correlation_id);
    create table engine.users(id,planka_user_id);
    insert into engine.users values ('a','11'),('b','22');
    """)
    return db


class PlankaStub:
    def __init__(self, lose):
        self.lose = lose
        self.projects, self.boards, self.lists = [], [], []
        self.members = [{"id": "31", "userId": "33", "role": "viewer"}]
        self.creation = SimpleNamespace(req=Mock(side_effect=self.create), create_list=Mock(side_effect=self.add_list))

    def respond(self, stage, item):
        if self.lose == "partial" and stage == "20":
            self.lose = None
            raise IncompleteRead(b"")
        if self.lose == stage:
            self.lose = None
            raise TimeoutError
        return item

    def create(self, method, path, data):
        target = self.projects if path == "/api/projects" else self.boards
        item = dict(data, id="10" if target is self.projects else "20")
        target.append(item)
        return self.respond(item["id"], {"item": item})

    def add_list(self, board, name, position):
        assert board == "20"
        item = {"id": str(len(self.lists)), "name": name}
        self.lists.append(item)
        return self.respond(name, item)

    def create_list(self, *args):
        return self.creation.create_list(*args)

    def me(self):
        return {"id": "33"}

    def board(self, board):
        assert board == "20"
        return {"item": self.boards[0], "included": {"lists": self.lists, "boardMemberships": self.members}}

    def req(self, method, path, data=None):
        if method == "GET" and path == "/api/projects":
            return {"items": self.projects}
        if method == "GET" and path == "/api/projects/10":
            return {"item": self.projects[0], "included": {"boards": self.boards}}
        if method == "POST" and path == "/api/boards/20/board-memberships":
            self.members.append(data)
            return {"item": data}
        if method == "POST":
            assert path in ("/api/projects", "/api/projects/10/boards")
            return self.creation.req(method, path, data)
        assert method == "PATCH"
        item = {"/api/projects/10": self.projects, "/api/boards/20": self.boards, "/api/board-memberships/31": self.members}[path][0]
        item.update(data)
        return {"item": item}


@pytest.mark.parametrize("lose", [None, "10", "20", "Running", "partial"])
def test_template_and_replay(monkeypatch, lose):  # G7-R12, m4, Q2
    remote = PlankaStub(lose)
    pk = remote.creation
    monkeypatch.setattr(board_factory, "Planka", lambda *a, **kw: remote)
    defaults = Mock()
    monkeypatch.setattr(users, "apply_default_grants", defaults)
    db, journal = database(), database()
    monkeypatch.setattr(board_factory, "tx", lambda dsn: journal, raising=False)
    cfg = SimpleNamespace(planka_url="fake", planka_api_key="", db_dsn="memory")

    def create():
        with db:
            return board_factory.create_project(db, cfg, name="Demo", key="import:x", owner_id="a", operator_id="b", actor="user:a", cid="c")

    if lose:
        with pytest.raises(ApiError) as error:
            create()
        assert error.value.status == 502
    for _ in range(2):
        assert create() == "p"
    assert pk.req.call_count == 2
    assert pk.create_list.call_count == 6
    assert "等待處理" in [c.args[1] for c in pk.create_list.call_args_list]
    defaults.assert_called_once_with(db, "p")
    assert remote.projects[0]["name"] == remote.boards[0]["name"] == "Demo"
    assert sorted((m["userId"], m["role"]) for m in remote.members) == [("11", "editor"), ("22", "editor"), ("33", "editor")]
    assert tuple(journal.execute("select planka_project_id, board_id from engine.board_creation where creation_key='import:x'").fetchone()) == ("10", "20")


def test_lost_board_response_then_renamed_retry(monkeypatch):  # m4, Q2
    remote = PlankaStub("20")
    monkeypatch.setattr(board_factory, "Planka", lambda *a, **kw: remote)
    monkeypatch.setattr(users, "apply_default_grants", Mock())
    db, journal = database(), database()
    db.execute("update engine.users set planka_user_id=null where id='b'")
    db.commit()
    monkeypatch.setattr(board_factory, "tx", lambda dsn: journal)
    cfg = SimpleNamespace(planka_url="fake", planka_api_key="", db_dsn="memory")

    def create(name):
        return board_factory.create_project(db, cfg, name=name, key="import:x", owner_id="a", operator_id="b", actor="user:a", cid="c")

    with pytest.raises(ApiError), db:
        create("First")
    with db:
        create("Revised")
        db.rollback()
    with db:
        assert create("Revised") == "p"
    assert len(remote.projects) == len(remote.boards) == 1
    assert remote.projects[0]["name"] == remote.boards[0]["name"] == "Revised"
    assert len(remote.lists) == 6
    assert {m["userId"] for m in remote.members} == {"11", "33"}
