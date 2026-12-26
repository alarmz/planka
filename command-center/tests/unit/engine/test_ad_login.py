"""ADR-0023 §2.2/§2.3 (package E4, cases D7-R7..R10): AD identities mapped onto engine.users, and the periodic re-check.

The database is an in-memory stand-in that understands exactly the statements ad_login issues (the real schema is exercised by
tests/integration_p2/test_ad_login.py); the directory is the in-memory one of test_ad.py. No socket is opened."""
from __future__ import annotations

import logging
import uuid
from contextlib import nullcontext
from datetime import UTC, datetime, timedelta

import pytest
from test_ad import ALICE_GUID, ALICE_PW, BASE, BOB_GUID, SVC_DN, SVC_PW, FakeDirectory, make_settings

ALICE_DN = f"cn=Alice Liddell,ou=people,{BASE}"
LOCAL_HASH = "scrypt$x"
WRONG_PW = "wrong-Secret-0001"
USER_COLUMNS = {"id", "username", "auth_source", "display_name", "email", "external_id", "disabled", "last_login_at"}


class _Result:
    def __init__(self, rows, rowcount: int | None = None) -> None:
        self.rows = rows
        self.rowcount = len(rows) if rowcount is None else rowcount

    def fetchone(self):
        return self.rows[0] if self.rows else None

    def fetchall(self):
        return self.rows


class FakeDb:
    def __init__(self) -> None:
        self.users: list[dict] = []
        self.sessions: list[dict] = []
        self.audit: list[tuple] = []
        self.now = datetime(2026, 12, 26, 9, 0, tzinfo=UTC)
        self.sql: list[tuple[str, list]] = []
        self.before_insert = lambda: None       # what another connection commits just before our INSERT / UPDATE runs
        self.before_update = lambda: None
        self.savepoints = 0

    def add_user(self, username: str, **over) -> dict:
        row = {"id": str(uuid.uuid4()), "username": username, "password_hash": LOCAL_HASH, "auth_source": "local", "display_name": None,
               "email": None, "external_id": None, "disabled": False, "last_login_at": None, "ad_checked_at": None,
               "planka_user_id": None, **over}
        self.users.append(row)
        return row

    def transaction(self):
        """A savepoint, as psycopg's nested conn.transaction(): what the block changed is undone when it raises (rows another
        connection committed meanwhile - the before_* hooks - stay)."""
        from contextlib import contextmanager

        @contextmanager
        def savepoint():
            self.savepoints += 1
            saved = {u["id"]: dict(u) for u in self.users}
            try:
                yield
            except BaseException:
                for u in self.users:
                    if u["id"] in saved:
                        u.update(saved[u["id"]])
                raise
        return savepoint()

    def by_id(self, user_id) -> dict:
        return next(u for u in self.users if u["id"] == user_id)

    def _public(self, u: dict) -> dict:
        return {k: u[k] for k in USER_COLUMNS}

    def execute(self, sql: str, params=()):
        q, p = " ".join(sql.split()), list(params)
        self.sql.append((q, p))
        if any(isinstance(v, str) and "\x00" in v for v in p):
            raise ValueError("PostgreSQL text fields cannot contain NUL (0x00) bytes")   # what psycopg does
        if q.startswith("select 1 from engine.users where lower(username) = %s and auth_source = 'local'"):
            return _Result([{"?column?": 1} for u in self.users if u["username"].lower() == p[0] and u["auth_source"] == "local"])
        if q.startswith("select id, username, auth_source, disabled from engine.users where external_id = %s for update"):
            return _Result([{k: u[k] for k in ("id", "username", "auth_source", "disabled")} for u in self.users if u["external_id"] == p[0]])
        if q.startswith("select planka_user_id, disabled from engine.users where external_id = %s"):
            assert "for update" not in q        # read before Planka is asked: no row lock is held across that request
            return _Result([{k: u[k] for k in ("planka_user_id", "disabled")} for u in self.users if u["external_id"] == p[0]])
        if q.startswith("update engine.users set planka_user_id = %s where id = %s and planka_user_id is null and not exists "
                        "(select 1 from engine.users o where o.planka_user_id = %s)"):
            assert p[0] == p[2]
            u = self.by_id(p[1])
            if u["planka_user_id"] is not None or any(o["planka_user_id"] == p[0] for o in self.users):
                return _Result([], 0)
            u["planka_user_id"] = p[0]
            return _Result([], 1)
        if q.startswith("insert into engine.audit (actor, action, object, result, correlation_id)"):
            self.audit.append(tuple(p))
            return _Result([], 1)
        if q.startswith("select 1 from engine.users where lower(username) = %s and id is distinct from %s"):
            return _Result([{"?column?": 1} for u in self.users if u["username"].lower() == p[0] and u["id"] != p[1]])
        if q.startswith("update engine.users set username = %s, display_name = %s, email = %s, last_login_at = now(), ad_checked_at = now() where id = %s"):
            self.before_update()
            u = self.by_id(p[3])
            if any(o["username"] == p[0] and o["id"] != u["id"] for o in self.users):
                import psycopg

                raise psycopg.errors.UniqueViolation('duplicate key value violates unique constraint "users_username_key"')
            u.update(username=p[0], display_name=p[1], email=p[2], last_login_at=self.now, ad_checked_at=self.now)
            return _Result([self._public(u)])
        if q.startswith("insert into engine.users (username, auth_source, display_name, email, external_id, last_login_at, ad_checked_at)"):
            assert "'ad'" in q and "on conflict do nothing" in q
            self.before_insert()
            if any(u["username"] == p[0] or u["external_id"] == p[3] for u in self.users):
                return _Result([])
            u = self.add_user(p[0], password_hash=None, auth_source="ad", display_name=p[1], email=p[2], external_id=p[3],
                              last_login_at=self.now, ad_checked_at=self.now)
            return _Result([self._public(u)])
        if q.startswith("select auth_source, external_id, (ad_checked_at is null or ad_checked_at <= now() - make_interval(secs => %s)) as due"):
            return _Result([{"auth_source": u["auth_source"], "external_id": u["external_id"],
                             "due": u["ad_checked_at"] is None or u["ad_checked_at"] <= self.now - timedelta(seconds=p[0])}
                            for u in self.users if u["id"] == p[1]])
        if q.startswith("update engine.users set ad_checked_at = now() where id = %s and auth_source = 'ad'"):
            assert "and (ad_checked_at is null or ad_checked_at <= now() - make_interval(secs => %s)) returning external_id" in q
            u = self.by_id(p[0])
            if u["auth_source"] != "ad" or (u["ad_checked_at"] and u["ad_checked_at"] > self.now - timedelta(seconds=p[1])):
                return _Result([])
            u["ad_checked_at"] = self.now
            return _Result([{"external_id": u["external_id"]}])
        if q.startswith("update engine.users set ad_checked_at = now() where id = %s"):
            self.by_id(p[0])["ad_checked_at"] = self.now
            return _Result([])
        if q.startswith("delete from engine.sessions where user_id = %s"):
            self.sessions = [s for s in self.sessions if s["user_id"] != p[0]]
            return _Result([])
        raise AssertionError(f"unexpected statement: {q}")


@pytest.fixture
def db(monkeypatch) -> FakeDb:
    from cc_engine.domain import ad_login

    database = FakeDb()
    monkeypatch.setattr(ad_login, "_misses", ad_login.OrderedDict())
    monkeypatch.setattr(ad_login, "monotonic", lambda: database.now.timestamp())
    monkeypatch.delenv("CC_AD_PLANKA_RETRY_S", raising=False)
    monkeypatch.setenv("CC_ENGINE_DB_DSN", "postgresql://unused")
    monkeypatch.setattr(ad_login, "tx", lambda dsn: nullcontext(database), raising=False)
    return database


@pytest.fixture
def directory() -> FakeDirectory:
    return FakeDirectory()


@pytest.fixture
def settings(tmp_path):
    return make_settings(tmp_path)


def no_planka(email: str) -> list[str]:
    return []


def login(db, settings, directory, username="alice", password=ALICE_PW, planka_ids=no_planka):
    from cc_engine.domain import ad_login

    return ad_login.login(db, settings, username, password, connect=directory.connect, planka_ids=planka_ids)


# ---------------------------------------------------------------- D7-R7
def test_first_login_creates_a_user_without_any_access(db, settings, directory):  # D7-R7 (D7-001)
    row = login(db, settings, directory)
    assert row is not None and set(row) == USER_COLUMNS
    assert (row["username"], row["auth_source"], row["display_name"], row["email"], row["external_id"], row["disabled"]) == \
        ("alice", "ad", "Alice Liddell", "alice@corp.example", str(ALICE_GUID), False)
    assert row["last_login_at"] == db.now
    stored = db.by_id(row["id"])
    assert stored["password_hash"] is None and stored["ad_checked_at"] == db.now
    assert len(db.users) == 1
    touched = " ".join(q for q, _ in db.sql)
    for table in ("user_roles", "project_grants", "default_grants", "agent_projects", "sessions"):
        assert table not in touched      # no role, no grant: an administrator opens access later (ADR-0023 §2.2)


@pytest.mark.parametrize("typed", ["alice", "alice@corp.example", "CORP\\alice", "Alice"])
def test_every_spelling_is_the_same_row(typed, db, settings, directory):  # D7-R7 (D7-001)
    first = login(db, settings, directory)
    again = login(db, settings, directory, username=typed)
    assert again is not None and again["id"] == first["id"] and len(db.users) == 1


def test_later_logins_refresh_name_and_email(db, settings, directory):  # D7-R7
    first = login(db, settings, directory)
    directory.entries[ALICE_DN].update(givenName=[b"Alicia"], sn=[b"Liddell-Hargreaves"], mail=[b"alicia@corp.example"])
    db.now += timedelta(hours=3)
    again = login(db, settings, directory)
    assert again["id"] == first["id"] and len(db.users) == 1
    assert (again["display_name"], again["email"], again["last_login_at"]) == ("Alicia Liddell-Hargreaves", "alicia@corp.example", db.now)
    del directory.entries[ALICE_DN]["mail"], directory.entries[ALICE_DN]["givenName"], directory.entries[ALICE_DN]["sn"]
    cleared = login(db, settings, directory)
    assert (cleared["display_name"], cleared["email"]) == (None, None)


def test_rename_in_ad_keeps_the_same_user(db, settings, directory):  # D7-R7 (D7-005)
    first = login(db, settings, directory)
    directory.entries[ALICE_DN]["sAMAccountName"] = [b"alicia"]     # renamed; objectGUID unchanged
    assert login(db, settings, directory) is None                   # the old name no longer exists in AD
    renamed = login(db, settings, directory, username="alicia")
    assert renamed["id"] == first["id"] and renamed["username"] == "alicia" and renamed["external_id"] == str(ALICE_GUID)
    assert len(db.users) == 1


def test_rename_onto_a_taken_name_keeps_the_old_username(db, settings, directory):  # D7-R7 / D7-R8
    first = login(db, settings, directory)
    other = db.add_user("alicia", auth_source="ad", password_hash=None, external_id=str(uuid.UUID(int=5)))
    directory.entries[ALICE_DN]["sAMAccountName"] = [b"alicia"]
    renamed = login(db, settings, directory, username="alicia")
    assert renamed["id"] == first["id"] and renamed["username"] == "alice"
    assert db.by_id(other["id"])["username"] == "alicia"


def test_auto_create_off_only_admits_known_users(db, tmp_path, directory):  # ADR-0023 §2.4 自動建立
    s = make_settings(tmp_path, auto_create=False)
    assert login(db, s, directory) is None and db.users == []
    known = db.add_user("alice", auth_source="ad", password_hash=None, external_id=str(ALICE_GUID))
    assert login(db, s, directory)["id"] == known["id"]


def test_ad_not_configured(db, directory):  # ADR-0023 §2.4: AD 未設定時行為與現在完全相同
    from cc_engine.domain import ad_login

    assert ad_login.login(db, None, "alice", ALICE_PW, connect=directory.connect) is None
    assert directory.binds == [] and db.sql == []


# ---------------------------------------------------------------- D7-R8
@pytest.mark.parametrize("local_name", ["alice", "Alice"])
def test_local_account_of_the_same_name_wins(local_name, db, settings, directory):  # D7-R8 (D7-005)
    local = db.add_user(local_name)
    for typed in ("alice", "alice@corp.example", "CORP\\alice", "ALICE"):
        assert login(db, settings, directory, username=typed) is None
    assert directory.binds == []                      # AD is not even asked: the name belongs to the local account
    assert db.users == [local] and local["auth_source"] == "local" and local["password_hash"] == LOCAL_HASH


def test_local_account_created_after_the_ad_user_still_wins(db, settings, directory):  # D7-R8
    login(db, settings, directory)
    directory.entries[ALICE_DN]["sAMAccountName"] = [b"root"]
    db.add_user("root")
    assert login(db, settings, directory, username="root") is None


def test_locally_disabled_ad_account_cannot_log_in(db, settings, directory):  # D7-R8
    row = login(db, settings, directory)
    db.by_id(row["id"])["disabled"] = True
    before = dict(db.by_id(row["id"]))
    assert login(db, settings, directory) is None
    assert db.by_id(row["id"]) == before              # nothing refreshed, not re-enabled


def test_recreated_ad_account_does_not_inherit_the_old_user(db, settings, directory):  # D7-R8 (保守：新的 objectGUID 不接手舊列)
    old = login(db, settings, directory)
    directory.entries[ALICE_DN]["objectGUID"] = [uuid.UUID(int=77).bytes_le]
    assert login(db, settings, directory) is None
    assert len(db.users) == 1 and db.users[0]["external_id"] == old["external_id"]


@pytest.mark.parametrize("password", ["", "wrong-password"])
def test_failed_ad_login_creates_nothing(password, db, settings, directory):  # D7-R7 / D7-R3
    assert login(db, settings, directory, password=password) is None
    assert login(db, settings, directory, username="nobody") is None
    assert db.users == []


@pytest.mark.parametrize("typed", ["alice\x00", "\x00", "al\x00ice", "CORP\\alice\x00", "*", "alice)(|(sAMAccountName=*"])
def test_filter_characters_in_the_name_are_a_plain_refusal(typed, db, settings, directory):  # D7-R2 (D7-002)
    assert login(db, settings, directory, username=typed) is None      # no database error for NUL, nobody else found for the rest
    assert db.users == []


def test_directory_values_the_database_cannot_hold_are_dropped(db, settings, directory):  # D7-R7
    directory.entries[ALICE_DN].update(givenName=[b"Al\x00ice"], mail=[b"alice\x00@corp.example"])
    row = login(db, settings, directory)
    assert row is not None and (row["display_name"], row["email"]) == ("Alice Liddell", "alice@corp.example")


def test_ad_down_surfaces_as_unavailable(db, settings, directory):  # D7-R6
    from cc_engine.domain import ad

    directory.down = True
    with pytest.raises(ad.AdUnavailable):
        login(db, settings, directory)
    assert db.users == []


# ---------------------------------------------------------------- D7-R9
def _session(db: FakeDb, user: dict) -> None:
    db.sessions.append({"user_id": user["id"], "token_hash": uuid.uuid4().hex})


def recheck(db, settings, directory, user):
    from cc_engine.domain import ad_login

    return ad_login.recheck(db, settings, {"id": user["id"], "username": user["username"]}, connect=directory.connect)


def test_recheck_waits_for_the_period(db, settings, directory):  # D7-R9
    user = login(db, settings, directory)
    _session(db, user)
    directory.binds.clear()
    db.now += timedelta(seconds=899)
    del directory.entries[ALICE_DN]                   # gone from AD, but the period has not passed
    assert recheck(db, settings, directory, user) is True
    assert directory.binds == [] and len(db.sessions) == 1
    db.now += timedelta(seconds=1)
    assert recheck(db, settings, directory, user) is False
    assert directory.binds == [SVC_DN] and db.sessions == []


@pytest.mark.parametrize("change", ["deleted", "disabled"])
def test_recheck_revokes_every_session(change, db, settings, directory):  # D7-R9 (D7-004)
    user = login(db, settings, directory)
    other = db.add_user("carol")
    _session(db, user), _session(db, user), _session(db, other)
    if change == "deleted":
        del directory.entries[ALICE_DN]
    else:
        directory.entries[ALICE_DN]["userAccountControl"] = [b"514"]
    db.now += timedelta(seconds=settings.recheck_s)
    assert recheck(db, settings, directory, user) is False
    assert db.sessions == [s for s in db.sessions if s["user_id"] == other["id"]] and len(db.sessions) == 1


def test_recheck_passes_and_restarts_the_period(db, settings, directory):  # D7-R9
    user = login(db, settings, directory)
    _session(db, user)
    db.now += timedelta(seconds=900)
    directory.entries[ALICE_DN]["sAMAccountName"] = [b"alicia"]     # a rename is not a reason to end the session
    directory.binds.clear()
    assert recheck(db, settings, directory, user) is True
    assert directory.binds == [SVC_DN] and len(db.sessions) == 1    # the query account only: no user password is involved
    assert db.by_id(user["id"])["ad_checked_at"] == db.now
    assert recheck(db, settings, directory, user) is True
    assert directory.binds == [SVC_DN]                               # not asked again within the period


def test_recheck_keeps_sessions_while_ad_is_down(db, settings, directory):  # D7-R9 (D7-004)
    user = login(db, settings, directory)
    _session(db, user)
    db.now += timedelta(seconds=900)
    directory.down = True
    assert recheck(db, settings, directory, user) is True
    assert len(db.sessions) == 1
    attempts = len(directory.binds)
    assert recheck(db, settings, directory, user) is True
    assert len(directory.binds) == attempts          # an outage is not retried on every request (each try may block for the timeout)
    directory.down = False
    del directory.entries[ALICE_DN]
    db.now += timedelta(seconds=900)
    assert recheck(db, settings, directory, user) is False and db.sessions == []


def test_recheck_period_comes_from_settings(db, tmp_path, directory):  # D7-R9 (CC_AD_RECHECK_S)
    s = make_settings(tmp_path, recheck_s=60)
    user = login(db, s, directory)
    _session(db, user)
    del directory.entries[ALICE_DN]
    db.now += timedelta(seconds=59)
    assert recheck(db, s, directory, user) is True
    db.now += timedelta(seconds=1)
    assert recheck(db, s, directory, user) is False


def test_recheck_ignores_local_accounts_and_missing_configuration(db, settings, directory):  # D7-R9
    from cc_engine.domain import ad_login

    local = db.add_user("carol")
    _session(db, local)
    assert recheck(db, settings, directory, local) is True
    user = login(db, settings, directory)
    _session(db, user)
    db.now += timedelta(days=1)
    directory.binds.clear()
    assert ad_login.recheck(db, None, {"id": user["id"], "username": "alice"}, connect=directory.connect) is True
    assert directory.binds == [] and len(db.sessions) == 2


# ---------------------------------------------------------------- D7-R10
def test_passwords_are_not_stored_returned_or_logged(db, settings, directory, caplog):  # D7-R10 (D7-006)
    from cc_engine.domain import ad

    caplog.set_level(logging.DEBUG)
    row = login(db, settings, directory)
    login(db, settings, directory, password=WRONG_PW)
    user = db.by_id(row["id"])
    db.now += timedelta(seconds=900)
    recheck(db, settings, directory, user)
    directory.down = True
    with pytest.raises(ad.AdUnavailable) as e:
        login(db, settings, directory)
    everything = f"{row!r} {db.users!r} {db.sql!r} {e.value!r} {e.value!s} " + " ".join(f"{r.getMessage()} {r.args!r}" for r in caplog.records)
    for secret in (ALICE_PW, SVC_PW, WRONG_PW):
        assert secret not in everything
    # the checks above looked at real material: the successful login's row, the statements of every call, the outage error
    assert row["external_id"] == str(ALICE_GUID) and str(BOB_GUID) not in everything      # one person's data, nobody else's
    assert "insert into engine.users" in everything and "AD is unavailable" in everything
    assert sum(1 for q, _ in db.sql if q.startswith("insert into engine.users")) == 1
    assert [u["password_hash"] for u in db.users] == [None]


# ================================================================ review fixes (docs/dev/tickets/p2/FIX-E4.md, P2-RE4)
# ---------------------------------------------------------------- RE4-5
def test_recheck_keeps_the_session_when_the_search_was_cut_short(db, settings, directory):  # RE4-5 / D7-R9
    user = login(db, settings, directory)
    _session(db, user)
    db.now += timedelta(seconds=900)
    directory.truncated = True                        # "cannot confirm" is not "gone"
    assert recheck(db, settings, directory, user) is True and len(db.sessions) == 1
    directory.truncated = False
    del directory.entries[ALICE_DN]                   # a complete answer without the account: gone
    db.now += timedelta(seconds=900)
    assert recheck(db, settings, directory, user) is False and db.sessions == []


def test_login_is_refused_when_the_search_was_cut_short(db, settings, directory):  # RE4-5 / D7-R4
    directory.truncated = True
    assert login(db, settings, directory) is None and db.users == []
    assert directory.binds == [SVC_DN]                # her password was not sent


# ---------------------------------------------------------------- RE4-7: two first logins at once, rename onto a fresh local name
def test_simultaneous_first_logins_of_one_account_both_succeed_with_one_row(db, settings, directory):  # RE4-7 / D7-R7
    """Both connections found no row for the objectGUID; the other one's INSERT commits first, ours inserts nothing."""
    def other_connection_commits() -> None:
        db.before_insert = lambda: None
        db.add_user("alice", password_hash=None, auth_source="ad", display_name="Alice Liddell", email="alice@corp.example",
                    external_id=str(ALICE_GUID), last_login_at=db.now, ad_checked_at=db.now)

    db.before_insert = other_connection_commits
    row = login(db, settings, directory)
    assert row is not None and set(row) == USER_COLUMNS
    assert (row["username"], row["auth_source"], row["external_id"], row["disabled"]) == ("alice", "ad", str(ALICE_GUID), False)
    assert len(db.users) == 1 and row["id"] == db.users[0]["id"]
    reads = [q for q, _ in db.sql if q.startswith("select id, username, auth_source, disabled from engine.users where external_id")]
    assert len(reads) == 2                            # read again by objectGUID (locked) after the INSERT lost


def test_losing_the_insert_to_someone_else_with_that_name_is_a_refusal(db, settings, directory):  # RE4-7 / D7-R8
    def a_local_alice_appears() -> None:
        db.before_insert = lambda: None
        db.add_user("alice")

    db.before_insert = a_local_alice_appears
    assert login(db, settings, directory) is None     # the name is someone else's row: never handed over by name
    assert [(u["username"], u["auth_source"], u["external_id"]) for u in db.users] == [("alice", "local", None)]


def test_row_found_after_a_lost_insert_is_checked_like_any_known_row(db, settings, directory):  # RE4-7 / D7-R8
    def other_connection_commits_a_disabled_row() -> None:
        db.before_insert = lambda: None
        db.add_user("alice", password_hash=None, auth_source="ad", external_id=str(ALICE_GUID), disabled=True)

    db.before_insert = other_connection_commits_a_disabled_row
    assert login(db, settings, directory) is None
    assert db.users[0]["disabled"] is True and db.users[0]["last_login_at"] is None


def test_rename_onto_a_local_name_created_meanwhile_keeps_the_old_name(db, settings, directory):  # RE4-7 / D7-R7, D7-R8
    """The name was free when we looked; a local account of that name commits before our UPDATE. No error reaches the
    caller, the local account is untouched and is not the row we return."""
    first = login(db, settings, directory)
    directory.entries[ALICE_DN].update(sAMAccountName=[b"alicia"], mail=[b"alicia@corp.example"])
    local: list[dict] = []

    def a_local_alicia_appears() -> None:
        db.before_update = lambda: None
        local.append(db.add_user("alicia"))

    db.before_update = a_local_alicia_appears
    renamed = login(db, settings, directory, username="alicia")
    assert renamed is not None and renamed["id"] == first["id"] != local[0]["id"]
    assert renamed["username"] == "alice" and renamed["email"] == "alicia@corp.example"      # old name kept, the rest refreshed
    assert db.savepoints >= 1                                                               # the failed UPDATE was undone, not the login
    assert (local[0]["username"], local[0]["auth_source"], local[0]["password_hash"], local[0]["external_id"]) == ("alicia", "local", LOCAL_HASH, None)
    assert len(db.users) == 2


def test_a_row_that_is_not_an_ad_account_is_never_returned_by_object_guid(db, settings, directory):  # RE4-7 (重新確認來源)
    db.add_user("someone", auth_source="local", external_id=str(ALICE_GUID))
    assert login(db, settings, directory) is None
    assert db.users[0]["username"] == "someone" and db.users[0]["last_login_at"] is None


# ---------------------------------------------------------------- ADR-0023 §2.6: the Planka user with the same e-mail address
class PlankaUsers:
    def __init__(self, found=None, error: Exception | None = None) -> None:
        self.found, self.error, self.asked = found or {}, error, []

    def __call__(self, email: str) -> list[str]:
        self.asked.append(email)
        if self.error is not None:
            raise self.error
        return list(self.found.get(email.lower(), []))


def test_first_login_binds_the_one_planka_user_with_the_same_email(db, settings, directory):  # ADR-0023 §2.6
    planka = PlankaUsers({"alice@corp.example": ["1357"]})
    row = login(db, settings, directory, planka_ids=planka)
    assert row is not None and set(row) == USER_COLUMNS
    assert db.by_id(row["id"])["planka_user_id"] == "1357" and planka.asked == ["alice@corp.example"]
    assert db.audit == [("user:alice", "user.link_planka", f"user:{row['id']}", "ok", None)]


def test_a_later_login_binds_a_user_who_was_not_bound_yet(db, settings, directory):  # ADR-0023 §2.6
    row = login(db, settings, directory)
    db.now += timedelta(hours=1)  # FIX-E4B #8: retry after the miss expires
    assert db.by_id(row["id"])["planka_user_id"] is None
    login(db, settings, directory, planka_ids=PlankaUsers({"alice@corp.example": ["1357"]}))
    assert db.by_id(row["id"])["planka_user_id"] == "1357" and len(db.audit) == 1


@pytest.mark.parametrize("found", [[], ["1357", "2468"]], ids=["none", "two"])
def test_no_or_several_planka_users_with_that_email_bind_nothing(found, db, settings, directory):  # ADR-0023 §2.6
    planka = PlankaUsers({"alice@corp.example": found})
    row = login(db, settings, directory, planka_ids=planka)
    assert row is not None and db.by_id(row["id"])["planka_user_id"] is None and db.audit == []
    assert planka.asked == ["alice@corp.example"]


def test_planka_identity_bound_to_another_account_is_not_taken(db, settings, directory):  # ADR-0023 §2.6
    other = db.add_user("operator", planka_user_id="1357")
    row = login(db, settings, directory, planka_ids=PlankaUsers({"alice@corp.example": ["1357"]}))
    assert row is not None and db.by_id(row["id"])["planka_user_id"] is None and db.audit == []
    assert db.by_id(other["id"])["planka_user_id"] == "1357"


def test_existing_binding_is_never_replaced_and_planka_is_not_asked(db, settings, directory):  # ADR-0023 §2.6
    row = login(db, settings, directory)
    db.by_id(row["id"])["planka_user_id"] = "42"       # linked by hand (engine-admin link-planka-user)
    planka = PlankaUsers({"alice@corp.example": ["1357"]})
    assert login(db, settings, directory, planka_ids=planka) is not None
    assert db.by_id(row["id"])["planka_user_id"] == "42" and planka.asked == [] and db.audit == []


def test_without_an_email_planka_is_not_asked(db, settings, directory):  # ADR-0023 §2.6
    del directory.entries[ALICE_DN]["mail"]
    planka = PlankaUsers({"": ["1357"]})
    row = login(db, settings, directory, planka_ids=planka)
    assert row is not None and db.by_id(row["id"])["planka_user_id"] is None and planka.asked == []


def _planka_errors() -> list[Exception]:
    from cc_engine.adapters.planka.client import PlankaError

    return [PlankaError(403, "/api/users"), PlankaError(500, "/api/users"), OSError("connection refused"), TimeoutError("timed out"),
            ValueError("not JSON"), KeyError("items"), RuntimeError("anything else")]


@pytest.mark.parametrize("index", range(7))
def test_planka_trouble_never_fails_the_login(index, db, settings, directory, caplog):  # ADR-0023 §2.6
    caplog.set_level(logging.DEBUG)
    planka = PlankaUsers(error=_planka_errors()[index])
    row = login(db, settings, directory, planka_ids=planka)
    assert row is not None and row["username"] == "alice" and planka.asked == ["alice@corp.example"]
    assert db.by_id(row["id"])["planka_user_id"] is None and db.audit == []
    assert ALICE_PW not in " ".join(f"{r.getMessage()} {r.args!r}" for r in caplog.records)


@pytest.mark.parametrize("case", ["wrong_password", "local_name", "disabled_here", "unknown", "auto_create_off"])
def test_planka_is_only_asked_for_a_login_that_can_succeed(case, db, tmp_path, directory):  # ADR-0023 §2.6
    s = make_settings(tmp_path, auto_create=case != "auto_create_off")
    planka = PlankaUsers({"alice@corp.example": ["1357"]})
    username, password = "alice", ALICE_PW
    if case == "wrong_password":
        password = WRONG_PW
    elif case == "local_name":
        db.add_user("alice")
    elif case == "disabled_here":
        db.add_user("alice", password_hash=None, auth_source="ad", external_id=str(ALICE_GUID), disabled=True)
    elif case == "unknown":
        username = "nobody"
    assert login(db, s, directory, username=username, password=password, planka_ids=planka) is None
    assert all(u["planka_user_id"] is None for u in db.users) and db.audit == []
    assert planka.asked == []


def test_planka_is_asked_before_any_row_is_locked(db, settings, directory):  # ADR-0023 §2.6 (db/conn.py: no network call inside a lock)
    login(db, settings, directory)
    db.now += timedelta(hours=1)  # FIX-E4B #8: retry after the miss expires
    seen: list[int] = []

    def planka(email: str) -> list[str]:
        seen.append(sum(1 for q, _ in db.sql if "for update" in q))
        return ["1357"]

    before = sum(1 for q, _ in db.sql if "for update" in q)
    login(db, settings, directory, planka_ids=planka)
    assert seen == [before]


class _FakePlanka:
    made: list[_FakePlanka] = []
    items: list[dict] = []

    def __init__(self, base_url, *, api_key=None, bearer=None, timeout=10) -> None:
        self.base_url, self.api_key, self.bearer, self.timeout, self.calls = base_url, api_key, bearer, timeout, []
        _FakePlanka.made.append(self)

    def req(self, method, path, data=None):
        self.calls.append((method, path, data))
        return {"items": _FakePlanka.items}


def test_default_planka_lookup_uses_the_service_user(monkeypatch):  # ADR-0023 §2.6
    from cc_engine.domain import ad_login

    _FakePlanka.made = []
    _FakePlanka.items = [{"id": 1357, "email": "Alice@Corp.Example", "username": "al"}, {"id": 2468, "email": "bob@corp.example"},
                         {"id": 3, "email": None}, {"id": 4}, {"id": 5, "email": "alice@corp.example.evil"}]
    monkeypatch.setattr(ad_login, "Planka", _FakePlanka)
    monkeypatch.setenv("CC_ENGINE_DB_DSN", "postgresql://unused")
    monkeypatch.setenv("CC_PLANKA_INTERNAL_URL", "http://planka:1337")
    monkeypatch.setenv("CC_PLANKA_SERVICE_API_KEY", "service-key-0001")
    assert ad_login.planka_ids_by_email("alice@corp.example") == ["1357"]
    assert ad_login.planka_ids_by_email("nobody@corp.example") == []
    pk = _FakePlanka.made[0]
    assert (pk.base_url, pk.api_key, pk.bearer) == ("http://planka:1337", "service-key-0001", None) and pk.timeout <= 5
    assert pk.calls == [("GET", "/api/users", None)]                 # a read; nothing is written to Planka
    monkeypatch.setenv("CC_PLANKA_SERVICE_API_KEY", "")
    made = len(_FakePlanka.made)
    assert ad_login.planka_ids_by_email("alice@corp.example") == [] and len(_FakePlanka.made) == made    # not configured: not asked


def test_default_planka_lookup_is_what_login_uses_and_its_failure_is_harmless(db, settings, directory, monkeypatch):  # ADR-0023 §2.6
    from cc_engine.domain import ad_login

    asked = []

    def broken(email: str) -> list[str]:
        asked.append(email)
        raise OSError("planka is down")

    monkeypatch.setattr(ad_login, "planka_ids_by_email", broken)
    row = ad_login.login(db, settings, "alice", ALICE_PW, connect=directory.connect)      # the signature auth.login uses
    assert row is not None and asked == ["alice@corp.example"] and db.by_id(row["id"])["planka_user_id"] is None


@pytest.mark.parametrize("failure", ["down", "truncated"])
def test_e4b_7_one_lookup_per_period_even_on_failure(db, settings, directory, failure):  # FIX-E4B #7
    from cc_engine.domain import ad_login

    user = login(db, settings, directory)
    _session(db, user)
    db.now += timedelta(seconds=900)
    directory.binds.clear()
    setattr(directory, failure, True)
    competing = []

    def connect(*args):
        competing.append(recheck(db, settings, directory, user))
        return directory.connect(*args)

    assert ad_login.recheck(db, settings, user, connect=connect)
    assert competing == [True] and len(directory.binds) == 1 and len(db.sessions) == 1
    setattr(directory, failure, False)
    del directory.entries[ALICE_DN]
    db.now += timedelta(seconds=900)
    assert not recheck(db, settings, directory, user) and db.sessions == []


def test_e4b_7_stale_due_read_loses_claim(db, settings, directory, monkeypatch):  # FIX-E4B #7
    user = login(db, settings, directory)
    db.now += timedelta(seconds=900)
    directory.binds.clear()
    execute = db.execute

    def raced(sql, params):
        result = execute(sql, params)
        if "as due" in sql:
            db.by_id(user["id"])["ad_checked_at"] = db.now  # another request won after our read
        return result

    monkeypatch.setattr(db, "execute", raced)
    assert recheck(db, settings, directory, user)
    assert directory.binds == []


@pytest.mark.parametrize(("value", "period"), [(None, 3600), ("15", 15), ("bad", 3600)])
def test_e4b_8_retry_miss_after_period(db, settings, directory, monkeypatch, value, period):  # FIX-E4B #8
    from cc_engine.domain import ad_login

    now = 100
    monkeypatch.setattr(ad_login, "monotonic", lambda: now, raising=False)
    monkeypatch.delenv("CC_AD_PLANKA_RETRY_S", raising=False)
    if value:
        monkeypatch.setenv("CC_AD_PLANKA_RETRY_S", value)
    planka = PlankaUsers()
    row = login(db, settings, directory, planka_ids=planka)
    planka.found["alice@corp.example"] = ["1357"]
    now += period - 1
    assert login(db, settings, directory, planka_ids=planka)["id"] == row["id"]
    assert len(planka.asked) == 1 and db.audit == []
    now += 1
    login(db, settings, directory, planka_ids=planka)
    assert len(planka.asked) == 2 and db.by_id(row["id"])["planka_user_id"] == "1357"
