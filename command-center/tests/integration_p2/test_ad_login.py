"""ADR-0023 (package E4, D7-R11..R13): AD login against the test directory of scripts/ldap-up.sh, through the real Engine.

Needs: the S1 stack, `scripts/ldap-up.sh` (test directory + Engine restarted with CC_AD_*), migrations 0024 and 0028, the
`user_admin` role of package E7 (`engine-admin grant --role user_admin`) and `auth.login` / the session check wired to
`ad_login.login` / `ad_login.recheck` (docs/dev/P2-CONTRACT.md §3.2). Never the company AD.

What this module may change (review P2-RE4 items 8 and 11):
- Only rows it created itself. The ids of the users it creates are tracked (`Created`); nothing is selected for cleanup by
  auth_source or by a name pattern. Every engine.users row that existed before a test is compared with itself afterwards.
- A local account that must share a name with a directory account gets a fresh random name, and the directory account is
  renamed to it: an existing account that happens to be called `carol` is never touched.
- No password or other secret is put on a command line (`cc_testkit.dbw.execute` passes parameters as psql arguments):
  secrets are compared inside this process, and a failure reports the place and a count, never the text that was searched.
"""
from __future__ import annotations

import json
import secrets
import subprocess
import threading
from pathlib import Path
from uuid import uuid4

import pytest
from cc_testkit.dbw import execute
from cc_testkit.fleet import register
from cc_testkit.http import Client
from cc_testkit.stack import ROOT, Stack, admin, run_script

API = "/api/v1"
LDAP_ENV = ROOT / ".state" / "ldap.env"
BIND_PASSWORD_FILE = ROOT / ".state" / "secrets" / "ad" / "bind_password"
GUID = {"alice": "11111111-1111-1111-1111-111111111111", "bob": "22222222-2222-2222-2222-222222222222",
        "carol": "33333333-3333-3333-3333-333333333333", "dora": "44444444-4444-4444-4444-444444444444",
        "erin": "55555555-5555-5555-5555-555555555555"}
SEED_GUIDS = ",".join(GUID.values())
SEED_NAMES = ",".join(GUID)


def ldap_env() -> dict[str, str]:
    assert LDAP_ENV.exists(), "test directory not provisioned: run scripts/ldap-up.sh"   # a FAIL, not a skip
    return dict(line.split("=", 1) for line in LDAP_ENV.read_text().splitlines() if "=" in line and not line.startswith("#"))


def ldap(*args: str) -> None:
    p = run_script("ldap-up.sh", *args, timeout=240)
    assert p.returncode == 0, f"ldap-up.sh {args[0]} failed rc={p.returncode}: {p.stderr[-600:]}"


def login(stack: Stack, username: str, password: str):
    c = Client(stack.engine_url)
    return c, c.post(f"{API}/auth/login", {"username": username, "password": password})


def user_rows(external_id: str) -> list[str]:
    """`id|username|auth_source|t-or-f` (t: no password hash). The flag is spelled out: PostgreSQL writes a boolean that is
    concatenated into text as `true` / `false`, not as the `t` / `f` of a boolean column (review item 12)."""
    return execute("""select id || '|' || username || '|' || auth_source || '|' || case when password_hash is null then 't' else 'f' end
                      from engine.users where external_id = :'x'""", x=external_id)


def backdate_recheck(external_id: str) -> None:
    execute("update engine.users set ad_checked_at = now() - interval '1 day' where external_id = :'x'", x=external_id)


def secrets_in_play() -> list[str]:
    env = ldap_env()
    return [env["CC_LDAP_USER_PASSWORD"], env["CC_LDAP_BIND_PASSWORD"], env["CC_LDAP_ADMIN_PASSWORD"], BIND_PASSWORD_FILE.read_text().rstrip("\r\n")]


def leaks(places: dict[str, str], more: tuple[str, ...] = ()) -> dict[str, int]:
    """Where a secret shows up: {place: how many of the secrets}. Holds no secret and no searched text, so that a failing
    assertion on the result cannot print one."""
    found: dict[str, int] = {}
    for place, text in places.items():
        n = sum(1 for secret in [*more, *secrets_in_play()] if secret and secret in text)
        if n:
            found[place] = n
    return found


def column(table: str, name: str, where: str = "true", **params: str) -> str:
    """Every value of one column, as one text, read into this process (the comparison with a secret happens here)."""
    assert table in ("engine.audit", "engine.users") and name.isidentifier()
    return "\n".join(execute(f"select coalesce({name}::text, '') from {table} where {where}", **params))  # noqa: S608 - fixed names above


class Created:
    """The engine.users rows (and agents) this test created: the only rows its cleanup touches."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.monkeypatch, self.local_ids, self.agent_ids = monkeypatch, [], []

    def local_user(self, prefix: str) -> tuple[str, str]:
        """A synthetic local account under a fresh random name, with a random password (handed to the admin CLI through
        the environment, never argv)."""
        name = f"{prefix}{uuid4().hex[:10]}"
        assert execute("select count(*) from engine.users where lower(username) = :'u'", u=name) == ["0"]
        password = secrets.token_hex(12) + "Aa1!"
        self.monkeypatch.setenv("D7_LOCAL_PASSWORD", password)
        self.local_ids.append(str(admin("ensure-user", "--username", name, "--password-env", "D7_LOCAL_PASSWORD")["user_id"]))
        return name, password


def _snapshot() -> dict[str, str]:
    """Every engine.users row by id, with the columns a careless cleanup would change."""
    rows = execute("""select id || '|' || username || '|' || auth_source || '|' || case when disabled then 'disabled' else 'enabled' end
                             || '|' || coalesce(external_id, '-') || '|' || coalesce(planka_user_id, '-')
                             || '|' || case when password_hash is null then 'no-hash' else md5(password_hash) end
                      from engine.users""")
    return {row.split("|", 1)[0]: row for row in rows}


@pytest.fixture
def stack() -> Stack:
    return Stack()


@pytest.fixture
def created(monkeypatch) -> Created:
    return Created(monkeypatch)


@pytest.fixture
def directory(created):
    """The seed accounts in the directory, and afterwards nothing left of what this test created in the Engine. Accounts
    that were there before the test are not touched, and that is checked."""
    env = ldap_env()
    ldap("reset")
    # Isolation instead of cleaning up other people's rows: a row that already carries a seed objectGUID or a seed name
    # (left by an interrupted run, or simply someone's account) is reported and left alone.
    stale = execute("select count(*) from engine.users where external_id = any(string_to_array(:'g', ','))", g=SEED_GUIDS)[0]
    named = execute("select count(*) from engine.users where lower(username) = any(string_to_array(:'n', ','))", n=SEED_NAMES)[0]
    assert (stale, named) == ("0", "0"), (
        f"engine.users already has {stale} row(s) with a seed objectGUID and {named} row(s) named like a seed account; "
        "this module does not modify rows it did not create - remove or rename them by hand, or use a fresh test database")
    before = _snapshot()
    try:
        yield env
    finally:
        ldap("start")      # back online if a test stopped it; a start is also a reset
        ad_ids = [i for i in execute("select id from engine.users where external_id = any(string_to_array(:'g', ','))", g=SEED_GUIDS)
                  if i not in before]
        mine = [*created.local_ids, *ad_ids]     # local accounts: created under names verified to be free; AD: not there before
        if mine:
            execute("""delete from engine.sessions where user_id = any(string_to_array(:'ids', ',')::uuid[]);
                       delete from engine.project_grants where user_id = any(string_to_array(:'ids', ',')::uuid[]);
                       delete from engine.user_roles where user_id = any(string_to_array(:'ids', ',')::uuid[]);
                       update engine.users set disabled = true where id = any(string_to_array(:'ids', ',')::uuid[]);
                       update engine.users set external_id = null, username = 'gone-' || id
                         where id = any(string_to_array(:'ids', ',')::uuid[]) and auth_source = 'ad';""", ids=",".join(mine))
        if created.agent_ids:
            execute("update engine.agents set state = 'disabled' where id = any(string_to_array(:'ids', ',')::uuid[])",
                    ids=",".join(created.agent_ids))
        after = _snapshot()
        changed = sorted(i for i, row in before.items() if i not in mine and after.get(i) != row)
        assert changed == [], f"{len(changed)} account(s) that existed before this test were changed by it"


@pytest.fixture
def user_admin(stack, created) -> Client:
    name, password = created.local_user("d7admin")
    admin("grant", "--username", name, "--role", "user_admin")
    c, r = login(stack, name, password)
    assert r.status == 200, f"user_admin login HTTP {r.status}"
    return c


# ---------------------------------------------------------------- D7-R11
def test_settings_page_is_for_user_admin_only(stack, directory, created, user_admin, tmp_path):  # D7-R11 (review item 9)
    # `plan` is the one capability the admin CLI registers without a project (engine/cc_engine/admin.py register-agent)
    agent_row = register(tmp_path, "claude-ai01", [], capabilities=("plan",))
    created.agent_ids.append(str(agent_row["agent_id"]))
    agent = stack.runner(agent_row["token_file"])
    with_both = {"Authorization": f"Bearer {agent_row['token_file'].read_text().strip()}"}
    for path, method, body in ((f"{API}/settings/auth", "GET", None), (f"{API}/settings/auth/test", "POST", {"username": "alice"})):
        assert Client(stack.engine_url).req(method, path, body).status == 401, f"anonymous {method} {path}"
        for role in ("operator", "owner", "viewer"):
            r = stack.engine_as(role).req(method, path, body)
            assert r.status == 403 and r.body["code"] == "forbidden", f"{role} {method} {path}: {r.status}"
        assert agent.req(method, path, body).status in (401, 403), f"agent token {method} {path}"   # §3.1: no agent token on user endpoints
        # a valid user_admin cookie does not make a request that also carries an agent token acceptable
        both = user_admin.req(method, path, body, headers=with_both)
        assert both.status in (401, 403), f"user_admin cookie + Bearer {method} {path}: {both.status}"
        assert user_admin.req(method, path, body).status == 200, f"user_admin {method} {path}"   # the cookie alone still works


def test_settings_page_content_has_no_password(stack, directory, user_admin):  # D7-R11 (D7-006)
    r = user_admin.get(f"{API}/settings/auth")
    assert r.status == 200 and set(r.body) == {"enabled", "host", "certificate_expires_at", "bind_password"}
    assert (r.body["enabled"], r.body["host"], r.body["bind_password"]) == (True, directory["CC_LDAP_HOST"], "present")
    assert r.body["certificate_expires_at"] and r.body["certificate_expires_at"].endswith("Z")
    found = leaks({"GET /settings/auth": json.dumps(r.body)})
    assert found == {}


@pytest.mark.parametrize(("change", "state"), [("world_readable", "bad_mode"), ("absent", "missing"), ("empty", "missing"),
                                               ("newline_only", "missing")])
def test_settings_page_reports_the_password_file_state(change, state, stack, directory, user_admin):  # D7-R11 (review item 13)
    saved = BIND_PASSWORD_FILE.read_bytes()
    try:
        if change == "absent":
            BIND_PASSWORD_FILE.unlink()
        elif change == "world_readable":
            BIND_PASSWORD_FILE.chmod(0o644)
        else:
            BIND_PASSWORD_FILE.write_bytes(b"" if change == "empty" else b"\n")
        # the page and the bind read the file with the same code: what the page says is what the connection test meets
        assert user_admin.get(f"{API}/settings/auth").body["bind_password"] == state
        r = user_admin.post(f"{API}/settings/auth/test", {"username": "alice"})
        assert r.status == 200 and r.body["ok"] is False
        assert [(s["step"], s["result"]) for s in r.body["steps"]] == [("tls", "pass"), ("bind", "fail"), ("search", "skipped")]
        assert r.body["steps"][1]["detail"] == f"bind_password_{state}"
        _, attempt = login(stack, "alice", directory["CC_LDAP_USER_PASSWORD"])
        assert attempt.status != 200                 # AD cannot be asked; nobody is let in on the strength of the local database
    finally:
        BIND_PASSWORD_FILE.write_bytes(saved)
        BIND_PASSWORD_FILE.chmod(0o640)


# ---------------------------------------------------------------- D7-R12
def _cid(r) -> str:
    cid = next((v for k, v in r.headers.items() if k.lower() == "x-correlation-id"), "")
    assert cid, "response without X-Correlation-Id"
    return cid


def _probe_audit(cid: str) -> list[str]:
    """The audit rows of ONE request (its correlation id), not of every connection test ever made on this database."""
    return execute("select action || '|' || object || '|' || result from engine.audit where correlation_id = :'c'", c=cid)


def test_connection_test_reports_each_step(stack, directory, user_admin):  # D7-R12
    url = f"{API}/settings/auth/test"
    r = user_admin.post(url, {"username": "alice"})
    assert r.status == 200 and r.body == {"ok": True, "steps": [{"step": "tls", "result": "pass", "detail": ""},
                                                                {"step": "bind", "result": "pass", "detail": ""},
                                                                {"step": "search", "result": "pass", "detail": ""}]}
    assert _probe_audit(_cid(r)) == ["auth.ad_test|settings:auth|ok"]                  # exactly one row, for this request
    for name in ("CORP\\alice", "alice@cctest.invalid"):
        assert user_admin.post(url, {"username": name}).body["ok"] is True
    for name in ("nobody", "*", "a*", "alice)(|(sAMAccountName=*"):
        r = user_admin.post(url, {"username": name})
        assert r.status == 200 and r.body["ok"] is False
        assert [(s["step"], s["result"], s["detail"]) for s in r.body["steps"]] == [("tls", "pass", ""), ("bind", "pass", ""), ("search", "fail", "not_found")]
        assert _probe_audit(_cid(r)) == ["auth.ad_test|settings:auth|failed"]
    for bad in ({}, {"username": ""}, {"username": "x" * 129}, {"username": "alice", "password": "x"}, {"username": 5}):
        r = user_admin.post(url, bad)
        assert r.status == 400 and _probe_audit(_cid(r)) == []                         # refused before any test ran: nothing audited
    ldap("stop")
    r = user_admin.post(url, {"username": "alice"})
    assert r.status == 200 and r.body["ok"] is False
    assert [(s["step"], s["result"]) for s in r.body["steps"]] == [("tls", "fail"), ("bind", "skipped"), ("search", "skipped")]
    assert _probe_audit(_cid(r)) == ["auth.ad_test|settings:auth|failed"]
    found = leaks({"POST /settings/auth/test": json.dumps(r.body)})
    assert found == {}


# ---------------------------------------------------------------- D7-R13
def test_d7_001_first_login_creates_a_user_without_access(stack, directory):  # D7-R13 / D7-001
    pw = directory["CC_LDAP_USER_PASSWORD"]
    project = stack.seed_board(f"D7-{uuid4().hex[:8]}")["project_id"]
    c, r = login(stack, "alice", pw)
    assert r.status == 200
    rows = user_rows(GUID["alice"])
    assert len(rows) == 1 and rows[0].split("|")[1:] == ["alice", "ad", "t"]          # no password hash for an AD user
    assert execute("select count(*) from engine.user_roles r join engine.users u on u.id = r.user_id where u.external_id = :'x'", x=GUID["alice"]) == ["0"]
    assert execute("select count(*) from engine.project_grants g join engine.users u on u.id = g.user_id where u.external_id = :'x'",
                   x=GUID["alice"]) == ["0"]
    me = c.get(f"{API}/me")
    assert me.status == 200 and me.body["roles"] == [] and me.body["owns_projects"] is False
    assert (me.body["auth_source"], me.body["display_name"]) == ("ad", "Alice Liddell")
    assert c.get(f"{API}/projects").body["items"] == []
    assert c.get(f"{API}/projects/{project}/tasks").status == 404
    for spelling in ("alice@cctest.invalid", "CORP\\alice", "Alice"):
        _, again = login(stack, spelling, pw)
        assert again.status == 200
    assert user_rows(GUID["alice"]) == rows                                            # three spellings, one person
    admin("grant", "--username", "alice", "--project-id", project, "--role", "operator")
    c, _ = login(stack, "alice", pw)                                                   # a grant change may end earlier sessions (E7)
    assert [p["id"] for p in c.get(f"{API}/projects").body["items"]] == [project]


def test_d7_001_simultaneous_first_logins_make_one_user(stack, directory):  # D7-R13 / D7-001 (review item 7)
    pw = directory["CC_LDAP_USER_PASSWORD"]
    n = 6
    gate, statuses = threading.Barrier(n), [0] * n

    def one(i: int) -> None:
        c = Client(stack.engine_url)
        gate.wait(timeout=30)
        statuses[i] = c.post(f"{API}/auth/login", {"username": "bob", "password": pw}).status

    threads = [threading.Thread(target=one, args=(i,)) for i in range(n)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(60)
    assert statuses == [200] * n                       # the right password is never refused because another login got there first
    rows = user_rows(GUID["bob"])
    assert len(rows) == 1 and rows[0].split("|")[1:] == ["bob", "ad", "t"]
    assert execute("select count(*) from engine.users where lower(username) = 'bob'") == ["1"]


def test_d7_002_every_refusal_looks_the_same(stack, directory):  # D7-R13 / D7-002
    pw = directory["CC_LDAP_USER_PASSWORD"]
    users_before = execute("select count(*) from engine.users")
    answers = []
    for username, password in (("alice", "not-the-password-0001"), ("alice", ""), ("nobody", pw), ("dora", pw), ("*", pw), ("a*", pw),
                               ("alice)(|(sAMAccountName=*", pw), ("(alice)", pw), ("ali\\ce", pw), ("alice\u0000", pw)):
        c, r = login(stack, username, password)
        assert r.status == 401, f"{username!r} (password {'empty' if not password else 'given'}): HTTP {r.status}"
        assert c.get(f"{API}/me").status == 401
        answers.append((r.status, r.body["code"], r.body["message"]))
    # wrong password, empty password, unknown, disabled, injection, NUL: one answer
    assert len(set(answers)) == 1
    assert execute("select count(*) from engine.users where external_id = any(string_to_array(:'g', ','))", g=SEED_GUIDS) == ["0"]   # nobody was created
    assert execute("select count(*) from engine.users") == users_before


def test_d7_003_untrusted_or_misnamed_server_is_refused(directory, tmp_path):  # D7-R13 / D7-003
    """The same adapter the Engine uses, from the host against the directory's loopback port. The certificate names
    `localhost`; 127.0.0.1 is not in it. There is no plain-LDAP listener to fall back to."""
    import time

    from cc_engine.domain import ad

    pw, port, tls = directory["CC_LDAP_USER_PASSWORD"], int(directory["CC_LDAP_PORT"]), Path(directory["CC_LDAP_TLS_DIR"])

    def settings(host: str, ca: Path | None, **over):
        return ad.AdSettings(**{"host": host, "port": port, "base_dn": directory["CC_LDAP_BASE_DN"], "bind_dn": directory["CC_LDAP_BIND_DN"],
                                "user_filter": directory["CC_LDAP_USER_FILTER"], "ca_file": str(ca) if ca else None,
                                "secrets_dir": ROOT / ".state" / "secrets", **over})

    good = ad.authenticate(settings("localhost", tls / "ca.crt"), "alice", pw)
    assert good is not None and good.external_id == GUID["alice"] and good.username == "alice"
    other = tmp_path / "other"
    done = subprocess.run(["bash", str(ROOT / "deploy" / "s1" / "ldap" / "make-ca.sh"), str(other), "other.ccs1.test"], capture_output=True, check=False)
    assert done.returncode == 0
    for s in (settings("127.0.0.1", tls / "ca.crt"),          # host name does not match the certificate
              settings("localhost", other / "ca.crt"),        # certificate signed by a CA we do not trust
              settings("localhost", None)):                   # private CA, system roots only
        started = time.monotonic()
        with pytest.raises(ad.AdUnavailable):
            ad.authenticate(s, "alice", pw)
        assert time.monotonic() - started < 10
        assert [x["result"] for x in ad.probe(s, "alice")] == ["fail", "skipped", "skipped"]
    assert ad.certificate_expiry(settings("localhost", tls / "ca.crt")) is not None
    assert ad.certificate_expiry(settings("127.0.0.1", tls / "ca.crt")) is None
    # review item 6: the whole login has one deadline. A local port that accepts the TCP connection and then says nothing
    # (the TLS handshake never completes): the configured 2 s are all the login may take, whatever stage it is stuck in.
    import socket

    with socket.socket() as silent:
        silent.bind(("127.0.0.1", 0))
        silent.listen(8)
        started = time.monotonic()
        with pytest.raises(ad.AdUnavailable):
            ad.authenticate(settings("127.0.0.1", tls / "ca.crt", port=silent.getsockname()[1], timeout_s=2), "alice", pw)
        assert 1.5 < time.monotonic() - started < 3


def test_d7_004_disabled_in_ad_ends_sessions_and_an_outage_does_not(stack, directory):  # D7-R13 / D7-004
    pw = directory["CC_LDAP_USER_PASSWORD"]
    erin, r = login(stack, "erin", pw)
    assert r.status == 200
    bob, r = login(stack, "bob", pw)
    assert r.status == 200
    ldap("set-uac", "erin", "514")
    assert erin.get(f"{API}/me").status == 200          # within the re-check period nothing is asked
    backdate_recheck(GUID["erin"])
    assert erin.get(f"{API}/me").status == 401          # period over: AD says disabled, every session of erin is gone
    assert execute("select count(*) from engine.sessions s join engine.users u on u.id = s.user_id where u.external_id = :'x'",
                   x=GUID["erin"]) == ["0"]
    assert login(stack, "erin", pw)[1].status == 401
    assert bob.get(f"{API}/me").status == 200
    ldap("stop")
    backdate_recheck(GUID["bob"])
    assert bob.get(f"{API}/me").status == 200           # AD offline: the session lives on until its own expiry
    assert bob.get(f"{API}/me").status == 200
    offline = login(stack, "alice", pw)[1]
    assert offline.status not in (200, 401)             # a new AD login fails, and not as "wrong password"
    assert "AD" in offline.body["message"]
    assert stack.engine_as("operator").get(f"{API}/me").status == 200    # local accounts still log in
    ldap("start")
    ldap("delete", "bob")
    backdate_recheck(GUID["bob"])
    assert bob.get(f"{API}/me").status == 401           # deleted in AD: same as disabled


def test_d7_005_local_name_wins_and_a_rename_keeps_the_user(stack, directory, created):  # D7-R13 / D7-005
    pw = directory["CC_LDAP_USER_PASSWORD"]
    # a local account and a directory account of the same name, under a name nobody else has (review item 8)
    name, local_pw = created.local_user("d7c")
    ldap("rename", "carol", name)
    assert login(stack, name, pw)[1].status == 401                    # the directory's account never takes the local name over
    assert login(stack, f"CORP\\{name}", pw)[1].status == 401
    assert login(stack, name, local_pw)[1].status == 200
    assert user_rows(GUID["carol"]) == []
    assert execute("select auth_source from engine.users where username = :'u'", u=name) == ["local"]

    assert login(stack, "erin", pw)[1].status == 200
    before = user_rows(GUID["erin"])
    renamed = f"d7e{uuid4().hex[:10]}"
    ldap("rename", "erin", renamed)
    assert login(stack, "erin", pw)[1].status == 401
    c, r = login(stack, renamed, pw)
    assert r.status == 200 and c.get(f"{API}/me").body["username"] == renamed
    after = user_rows(GUID["erin"])
    assert len(after) == 1 and after[0].split("|")[0] == before[0].split("|")[0]      # same engine.users row

    # renamed in AD onto a name that is a local account's: the AD user is not let in under it and nobody's row changes hands
    assert login(stack, "alice", pw)[1].status == 200
    alice = user_rows(GUID["alice"])
    ldap("rename", "alice", name)
    assert login(stack, name, pw)[1].status == 401
    assert user_rows(GUID["alice"]) == alice
    assert execute("select auth_source || '|' || coalesce(external_id, '-') from engine.users where username = :'u'", u=name) == ["local|-"]


def test_d7_006_no_password_in_audit_or_users(stack, directory, user_admin):  # D7-R13 / D7-006 (review item 11)
    pw = directory["CC_LDAP_USER_PASSWORD"]
    marker = f"d7-typed-{uuid4().hex}"
    since = execute("select now()::text")[0]
    assert login(stack, "alice", pw)[1].status == 200
    assert login(stack, "alice", marker)[1].status == 401
    user_admin.post(f"{API}/settings/auth/test", {"username": "alice"})
    places = {f"engine.audit.{name}": column("engine.audit", name, "at >= :'since'::timestamptz", since=since)
              for name in ("actor", "action", "object", "result", "correlation_id")}
    places.update({f"engine.users.{name}": column("engine.users", name)
                   for name in ("username", "password_hash", "display_name", "email", "external_id", "planka_user_id")})
    assert "auth.login" in places["engine.audit.action"] and "auth.ad_test" in places["engine.audit.action"]   # the rows were really read
    assert GUID["alice"] in places["engine.users.external_id"]
    found = leaks(places, more=(marker,))
    assert found == {}
    logs = subprocess.run(["docker", "logs", "--since", "10m", f"{stack.env['CC_STACK_NAME']}-engine-1"], capture_output=True, text=True, check=False)
    assert logs.returncode == 0
    found = leaks({"engine log (stdout)": logs.stdout, "engine log (stderr)": logs.stderr}, more=(marker,))
    assert found == {}


# ---------------------------------------------------------------- ADR-0023 §2.6 (2026-12-27): only an administrator links a Planka user
def _planka_user(pk: Client, email: str) -> tuple[str, bool]:
    """(id, created here) of the Planka user with this e-mail address; created when there is none."""
    name = f"d7p{uuid4().hex[:10]}"
    r = pk.post("/api/users", {"email": email, "password": secrets.token_hex(12) + "Aa1!", "name": name, "username": name, "role": "boardUser"})
    if r.status == 200:
        return str(r.body["item"]["id"]), True
    existing = [u for u in pk.get("/api/users").body["items"] if (u.get("email") or "").lower() == email]
    assert len(existing) == 1, f"create Planka user HTTP {r.status}, and {len(existing)} existing user(s) with that address"
    return str(existing[0]["id"]), False


def test_only_an_administrator_links_a_planka_user_and_one_planka_user_acts_for_one_account(stack, directory):  # ADR-0023 §2.6
    pw = directory["CC_LDAP_USER_PASSWORD"]
    pk = stack.planka()
    planka_id, mine = _planka_user(pk, "alice@cctest.invalid")       # the seed's mail attribute of alice
    guid_of = "select coalesce(planka_user_id, '-') from engine.users where external_id = :'x'"
    try:
        assert execute("select count(*) from engine.users where planka_user_id = :'p'", p=planka_id) == ["0"]
        # a Planka user with the very same e-mail address exists: signing in, twice, links nothing
        assert login(stack, "alice", pw)[1].status == 200 and login(stack, "alice", pw)[1].status == 200
        assert login(stack, "bob", pw)[1].status == 200
        assert execute(guid_of, x=GUID["alice"]) == ["-"] and execute(guid_of, x=GUID["bob"]) == ["-"]
        # the administrator's command links, and says so in the audit log
        assert admin("link-planka-user", "--username", "alice", "--planka-identifier", "alice@cctest.invalid")["planka_user_id"] == planka_id
        assert execute(guid_of, x=GUID["alice"]) == [planka_id]
        assert execute("""select a.actor || '|' || a.result from engine.audit a join engine.users u on a.object = 'user:' || u.id
                          where a.action = 'user.link_planka' and u.external_id = :'x'""", x=GUID["alice"]) == [f"admin|{planka_id}"]
        # that Planka user cannot act for a second account: the command refuses, and so does the database on its own
        refused = run_script("engine-admin.sh", "link-planka-user", "--username", "bob", "--planka-identifier", "alice@cctest.invalid")
        assert refused.returncode == 2 and "alice" in refused.stderr and "unlink-planka-user" in refused.stderr
        with pytest.raises(RuntimeError, match="users_planka_user_id_key"):
            execute("update engine.users set planka_user_id = :'p' where external_id = :'x'", p=planka_id, x=GUID["bob"])
        assert execute(guid_of, x=GUID["bob"]) == ["-"]
        # a later sign-in keeps the link; after unlink the Planka user is free for the other account
        assert login(stack, "alice", pw)[1].status == 200 and execute(guid_of, x=GUID["alice"]) == [planka_id]
        assert admin("unlink-planka-user", "--username", "alice")["planka_user_id"] is None
        assert admin("link-planka-user", "--username", "bob", "--planka-identifier", "alice@cctest.invalid")["planka_user_id"] == planka_id
        assert execute(guid_of, x=GUID["alice"]) == ["-"] and execute(guid_of, x=GUID["bob"]) == [planka_id]
    finally:
        execute("update engine.users set planka_user_id = null where external_id = any(string_to_array(:'g', ','))", g=SEED_GUIDS)
        if mine:
            pk.req("DELETE", f"/api/users/{planka_id}")
