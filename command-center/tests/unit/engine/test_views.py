"""PM-4 saved views (ADR-0028 §5): the rules that need no database - what a name and a query may be, and who may see or
change a view. The same rules through the real Engine and Postgres are in tests/integration_pm/test_views.py."""
import pytest
from cc_engine.domain import views
from cc_engine.domain.errors import ApiError

ME, OTHER, PROJECT = "11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222", "33333333-3333-3333-3333-333333333333"


def status_of(fn, *args):
    with pytest.raises(ApiError) as e:
        fn(*args)
    return e.value.status


# ---------------------------------------------------------------- PM4-R10: name
@pytest.mark.parametrize("name", ["", "   ", "\t\n", "字" * 61, "a" * 61])
def test_pm4_r10_name_blank_or_over_60_characters_is_refused(name):
    assert status_of(views.clean_name, name) == 400


def test_pm4_r10_name_is_trimmed_and_60_characters_is_allowed():
    assert views.clean_name("  我的進行中  ") == "我的進行中"
    assert views.clean_name("字" * 60) == "字" * 60
    assert views.clean_name(" " + "a" * 60 + " ") == "a" * 60  # the limit counts what is stored


# ---------------------------------------------------------------- PM4-R10: query
def test_pm4_r10_every_allowed_key_is_accepted_and_the_text_is_kept_as_sent():
    q = ("state=RUNNING&state=READY&priority=1&agent_id=a&milestone_id=none&q=%E7%99%BB%E5%85%A5&sort=updated&group=state"
         "&layout=board&collapsed=DONE&project_id=" + PROJECT)
    assert views.clean_query(q, shared=False) == q
    assert views.clean_query("", shared=False) == ""  # "no filter" is a view too


def test_pm4_r10_query_over_2000_characters_is_refused():
    ok = "q=" + "a" * 1998
    assert len(ok) == 2000 and views.clean_query(ok, shared=False) == ok
    assert status_of(views.clean_query, ok + "a", False) == 400


@pytest.mark.parametrize("query", ["view=abc", "state=RUNNING&page=2", "state=RUNNING&=x", "State=RUNNING", "redirect=//evil.example"])
def test_pm4_r10_query_with_a_key_that_is_not_allowed_is_refused(query):
    assert status_of(views.clean_query, query, False) == 400


@pytest.mark.parametrize("query", ["?state=RUNNING", "state=RUNNING#x", "state=RUNNING\n", "q=a\x00b", "/tasks?state=RUNNING"])
def test_pm4_r10_query_that_is_not_a_plain_query_string_is_refused(query):
    assert status_of(views.clean_query, query, False) == 400


# ---------------------------------------------------------------- PM4-R6: a shared view is one project's
@pytest.mark.parametrize("query", ["project_id=" + PROJECT, "state=RUNNING&project_id=" + PROJECT, "project_id=", "project%5Fid=" + PROJECT])
def test_pm4_r6_shared_view_query_may_not_carry_project_id(query):
    assert status_of(views.clean_query, query, True) == 400
    if "%5F" not in query:
        assert views.clean_query(query, shared=False) == query  # a view of mine may span projects


# ---------------------------------------------------------------- PM4-R5: who may change a view
def mine(owner=ME):
    return {"owner_user_id": owner, "project_id": None}


def shared(owner=OTHER):
    return {"owner_user_id": owner, "project_id": PROJECT}


def test_pm4_r5_my_own_view_may_be_changed():
    views.check_write(mine(), ME, None)
    views.check_write(mine(), ME, "viewer")  # a role in some project has nothing to do with a view of mine


@pytest.mark.parametrize("role", [None, "viewer", "operator", "owner"])
def test_pm4_r5_someone_elses_private_view_does_not_exist_for_me(role):
    assert status_of(views.check_write, mine(OTHER), ME, role) == 404


def test_pm4_r5_shared_view_only_the_project_owner_may_change():
    views.check_write(shared(), ME, "owner")  # any owner of the project, not only the one who created it
    assert status_of(views.check_write, shared(), ME, "operator") == 403
    assert status_of(views.check_write, shared(), ME, "viewer") == 403


def test_pm4_r5_shared_view_of_a_project_without_a_grant_does_not_exist_even_for_its_creator():
    assert status_of(views.check_write, shared(), ME, None) == 404
    assert status_of(views.check_write, shared(ME), ME, None) == 404  # the grant was taken away after the view was made


def test_pm4_r5_not_found_reads_the_same_for_missing_private_and_no_grant():
    def message(fn, *args):
        with pytest.raises(ApiError) as e:
            fn(*args)
        return (e.value.status, e.value.code, e.value.message, e.value.details)

    assert message(views.check_write, mine(OTHER), ME, None) == message(views.check_write, shared(), ME, None) \
        == message(views.check_write, None, ME, None)


# ---------------------------------------------------------------- shape (contract §3.2)
def test_view_json_has_the_contract_fields_and_can_edit():
    from datetime import UTC, datetime

    row = {"id": "44444444-4444-4444-4444-444444444444", "name": "進行中的登入", "project_id": None, "project_name": None,
           "query": "state=RUNNING", "owner_user_id": ME, "updated_at": datetime(2026, 12, 24, 1, 2, 3, tzinfo=UTC)}
    assert views.view_json(row, ME, None) == {
        "id": row["id"], "name": "進行中的登入", "project_id": None, "project_name": None, "query": "state=RUNNING",
        "can_edit": True, "updated_at": "2026-12-24T01:02:03.000Z"}
    team = {**row, "project_id": PROJECT, "project_name": "真實 AI 試跑", "owner_user_id": OTHER}
    assert views.view_json(team, ME, "owner")["can_edit"] is True
    assert views.view_json(team, ME, "operator") == {**views.view_json(team, ME, "owner"), "can_edit": False}
    assert views.view_json(team, ME, "operator")["project_id"] == PROJECT


def test_limits_are_the_work_order_numbers():
    assert (views.MAX_MINE, views.MAX_SHARED, views.NAME_MAX, views.QUERY_MAX) == (50, 20, 60, 2000)
    assert set(views.QUERY_KEYS) == {"project_id", "state", "priority", "agent_id", "milestone_id", "q", "sort", "group", "layout", "collapsed"}


# ---------------------------------------------------------------- PM4-R5 (FIX-W7 #1): the grant is checked again after the wait
VIEW = "44444444-4444-4444-4444-444444444444"
USER = {"id": ME, "username": "me"}


class _Rows:
    def __init__(self, rows):
        self.rows = rows

    def fetchone(self):
        return self.rows[0] if self.rows else None

    def fetchall(self):
        return self.rows


class RacingDb:
    """Stands in for the connection and answers the statements of views.py the way Postgres does when an administrator
    changes my grant while my request waits for a lock: every read before the wait sees `before`, every statement that
    starts after it sees `after`. The row lock of a view is itself a wait, and the grant joined to that statement was read
    before it. The real two-connection race is in tests/integration_pm/test_views.py."""

    def __init__(self, before, after, shared=True, count=0):
        self.before, self.after, self.shared, self.count = before, after, shared, count
        self.waited = False
        self.sql: list[str] = []

    def _view(self, role):
        from datetime import UTC, datetime

        return {"id": VIEW, "name": "共用", "query": "state=RUNNING", "owner_user_id": OTHER if self.shared else ME,
                "project_id": PROJECT if self.shared else None, "project_name": "真實 AI 試跑" if self.shared else None,
                "role": role if self.shared else None, "updated_at": datetime(2026, 12, 24, 1, 2, 3, tzinfo=UTC)}

    def execute(self, sql, params=None):
        s = " ".join(sql.lower().split())
        self.sql.append(s)
        now = self.after if self.waited else self.before
        if "pg_advisory_xact_lock" in s:
            self.waited = True
            return _Rows([])
        if s.startswith("select v.*"):
            if "for update of v" in s:
                self.waited = True
                return _Rows([self._view(self.before)])
            return _Rows([self._view(now)])
        if s.startswith("select role from engine.project_grants"):
            return _Rows([{"role": now}] if now else [])
        if s.startswith("select count(*)"):
            return _Rows([{"n": self.count}])
        if s.startswith("insert into engine.saved_views"):
            return _Rows([{"id": VIEW}])
        if s.startswith(("update engine.saved_views", "delete from engine.saved_views")):
            return _Rows([])
        raise AssertionError(f"statement the stand-in does not know: {s}")

    def writes(self):
        return [s for s in self.sql if s.startswith(("insert", "update", "delete"))]

    def after_wait(self):
        at = next(i for i, s in enumerate(self.sql) if "pg_advisory_xact_lock" in s or "for update of v" in s)
        return self.sql[at + 1:]


def refusal(fn, *args):
    with pytest.raises(ApiError) as e:
        fn(*args)
    return (e.value.status, e.value.code)


@pytest.mark.parametrize(("after", "expected"), [(None, (404, "not_found")), ("operator", (403, "forbidden")), ("viewer", (403, "forbidden"))])
def test_pm4_r5_create_shared_checks_the_grant_again_after_waiting_for_the_list_lock(after, expected):
    db = RacingDb(before="owner", after=after)
    assert refusal(views.create, db, USER, "共用", "state=RUNNING", PROJECT) == expected
    assert db.waited, "precondition: the request did wait for the lock of the project's list"
    assert db.writes() == []


def test_pm4_r5_create_shared_after_revocation_is_404_even_when_the_list_is_full():
    """Otherwise the 409 would tell someone without a grant that the project exists and has 20 shared views."""
    db = RacingDb(before="owner", after=None, count=views.MAX_SHARED)
    assert refusal(views.create, db, USER, "共用", "state=RUNNING", PROJECT) == (404, "not_found")
    assert db.writes() == []


@pytest.mark.parametrize(("after", "expected"), [(None, (404, "not_found")), ("operator", (403, "forbidden")), ("viewer", (403, "forbidden"))])
def test_pm4_r5_update_and_delete_shared_check_the_grant_again_after_waiting_for_the_view_lock(after, expected):
    db = RacingDb(before="owner", after=after)
    assert refusal(views.update, db, USER, VIEW, "被改了", None) == expected
    assert db.writes() == []
    db = RacingDb(before="owner", after=after)
    assert refusal(views.delete, db, USER, VIEW) == expected
    assert db.writes() == []


def test_pm4_r5_the_check_after_the_wait_keeps_the_grant_locked_until_the_write_is_committed():
    """FOR SHARE on the grant row: a revoke or a role change that comes later waits for this transaction."""
    for run in (lambda db: views.create(db, USER, "共用", "state=RUNNING", PROJECT),
                lambda db: views.update(db, USER, VIEW, "改名", None), lambda db: views.delete(db, USER, VIEW)):
        db = RacingDb(before="owner", after="owner")
        run(db)
        locked = [i for i, s in enumerate(db.after_wait()) if "engine.project_grants" in s and s.endswith("for share")]
        wrote = [i for i, s in enumerate(db.after_wait()) if s.startswith(("insert", "update", "delete"))]
        assert len(wrote) == 1 and locked and locked[0] < wrote[0], db.sql


def test_pm4_r5_an_owner_who_stays_owner_and_a_view_of_mine_still_write():
    db = RacingDb(before="owner", after="owner")
    assert views.create(db, USER, "共用", "state=RUNNING", PROJECT)["can_edit"] is True
    db = RacingDb(before=None, after=None, shared=False)
    assert views.update(db, USER, VIEW, "改名", None)["id"] == VIEW
    assert len(db.writes()) == 1
    assert not any("for share" in s for s in db.sql), "a view of mine depends on no grant"
    db = RacingDb(before=None, after=None, shared=False)
    views.delete(db, USER, VIEW)
    assert len(db.writes()) == 1
