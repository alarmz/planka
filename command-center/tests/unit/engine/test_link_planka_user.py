"""engine-admin link-planka-user / unlink-planka-user: the only way an account gets the Planka user that acts for it
(ADR-0023 §2.6, owner decision 2026-12-27). One Planka user acts for at most one account."""
from __future__ import annotations

import argparse
from contextlib import nullcontext
from types import SimpleNamespace

import pytest
from cc_engine import admin

PLANKA = [{"id": 1357, "email": "alice@corp.example", "username": "al"}, {"id": 2468, "email": "bob@corp.example", "username": "bob"},
          {"id": 9, "email": "al@corp.example", "username": "twin"}, {"id": 10, "email": "twin@corp.example", "username": "x"},
          {"id": 11, "email": "x@corp.example", "username": "twin@corp.example"}]


class _Result:
    def __init__(self, rows):
        self.rows = rows

    def fetchone(self):
        return self.rows[0] if self.rows else None


class FakeDb:
    def __init__(self, users):
        self.users, self.audit = users, []

    def execute(self, sql, params=()):
        q, p = " ".join(sql.split()), list(params)
        if q == "select id, planka_user_id from engine.users where username = %s for update":
            return _Result([{"id": u["id"], "planka_user_id": u["planka_user_id"]} for u in self.users if u["username"] == p[0]])
        if q == "select username from engine.users where planka_user_id = %s and id <> %s":
            return _Result([{"username": u["username"]} for u in self.users if u["planka_user_id"] == p[0] and u["id"] != p[1]])
        if q == "update engine.users set planka_user_id = %s where id = %s":
            next(u for u in self.users if u["id"] == p[1])["planka_user_id"] = p[0]
            return _Result([])
        if q.startswith("insert into engine.audit (actor, action, object, result, correlation_id)"):
            self.audit.append(tuple(p))
            return _Result([])
        raise AssertionError(q)


@pytest.fixture
def db(monkeypatch):
    database = FakeDb([{"id": "u-alice", "username": "alice", "planka_user_id": None},
                       {"id": "u-op", "username": "operator", "planka_user_id": "2468"}])
    monkeypatch.setenv("CC_ENGINE_DB_DSN", "postgresql://unused")
    monkeypatch.setattr(admin, "tx", lambda dsn: nullcontext(database))
    monkeypatch.setattr(admin, "planka_admin", lambda: SimpleNamespace(req=lambda method, path, data=None: {"items": PLANKA}))
    return database


def link(username, identifier):
    return admin.cmd_link_planka_user(argparse.Namespace(username=username, planka_identifier=identifier))


def by(db, username):
    return next(u for u in db.users if u["username"] == username)


@pytest.mark.parametrize("identifier", ["alice@corp.example", "al"], ids=["email", "username"])
def test_links_and_leaves_an_audit_entry(db, capsys, identifier):
    assert link("alice", identifier) == 0
    assert by(db, "alice")["planka_user_id"] == "1357"
    assert db.audit == [("admin", "user.link_planka", "user:u-alice", "1357", None)]
    assert '"planka_user_id": "1357"' in capsys.readouterr().out


def test_a_planka_user_that_acts_for_another_account_is_refused(db, capsys):
    assert link("alice", "bob") == 2
    assert by(db, "alice")["planka_user_id"] is None and by(db, "operator")["planka_user_id"] == "2468" and db.audit == []
    err = capsys.readouterr().err
    assert "operator" in err and "unlink-planka-user" in err


def test_an_identifier_that_names_two_planka_users_is_refused(db, capsys):
    assert link("alice", "twin@corp.example") == 2       # one user's e-mail address, another user's user name
    assert by(db, "alice")["planka_user_id"] is None and db.audit == []
    assert "more than one" in capsys.readouterr().err


def test_linking_again_to_the_same_planka_user_changes_nothing(db):
    assert link("operator", "bob") == 0
    assert by(db, "operator")["planka_user_id"] == "2468" and db.audit == []


def test_a_link_can_be_moved_to_a_free_planka_user(db):
    assert link("operator", "al") == 0
    assert by(db, "operator")["planka_user_id"] == "1357"
    assert db.audit == [("admin", "user.link_planka", "user:u-op", "1357", None)]


@pytest.mark.parametrize(("username", "identifier", "message"), [("nobody", "al", "no such Command Center user"),
                                                                 ("alice", "ghost", "no such Planka user")])
def test_unknown_names_are_refused(db, capsys, username, identifier, message):
    assert link(username, identifier) == 2
    assert message in capsys.readouterr().err and db.audit == []


def test_unlink_frees_the_planka_user_for_another_account(db):
    assert admin.cmd_unlink_planka_user(argparse.Namespace(username="operator")) == 0
    assert by(db, "operator")["planka_user_id"] is None
    assert db.audit == [("admin", "user.unlink_planka", "user:u-op", "2468", None)]
    assert link("alice", "bob") == 0 and by(db, "alice")["planka_user_id"] == "2468"


def test_unlink_of_an_account_without_a_link_changes_nothing(db):
    assert admin.cmd_unlink_planka_user(argparse.Namespace(username="alice")) == 0 and db.audit == []
    assert admin.cmd_unlink_planka_user(argparse.Namespace(username="nobody")) == 2


def test_both_commands_are_on_the_command_line(db):
    assert admin.main(["unlink-planka-user", "--username", "operator"]) == 0 and by(db, "operator")["planka_user_id"] is None
    assert admin.main(["link-planka-user", "--username", "alice", "--planka-identifier", "bob"]) == 0
    assert by(db, "alice")["planka_user_id"] == "2468"


def test_the_database_refuses_a_second_account_for_one_planka_user():
    """The command checks first; the index is what holds when two commands run at the same moment."""
    from pathlib import Path

    versions = Path(admin.__file__).parent / "db" / "migrations" / "versions"
    sql = " ".join((versions / "0029_planka_user_unique.py").read_text().split())
    assert "create unique index users_planka_user_id_key on engine.users (planka_user_id) where planka_user_id is not null" in sql
    assert 'down_revision = "0028"' in sql and "drop index engine.users_planka_user_id_key" in sql
