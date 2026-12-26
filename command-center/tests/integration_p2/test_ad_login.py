"""ADR-0023 (package E4, D7-R11..R13): AD login against the test directory of scripts/ldap-up.sh, through the real Engine.

Needs: the S1 stack, `scripts/ldap-up.sh` (test directory + Engine restarted with CC_AD_*), migrations 0024 and 0028, the
`user_admin` role of package E7 (`engine-admin grant --role user_admin`), and - for D7-R13 - `auth.login` / the session check
wired to `ad_login.login` / `ad_login.recheck` by the integrator (docs/dev/P2-CONTRACT.md §3.2). Never the company AD.
"""
from __future__ import annotations

import json
import secrets
import subprocess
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


def ldap_env() -> dict[str, str]:
    assert LDAP_ENV.exists(), "test directory not provisioned: run scripts/ldap-up.sh"   # a FAIL, not a skip
    return dict(line.split("=", 1) for line in LDAP_ENV.read_text().splitlines() if "=" in line and not line.startswith("#"))


def ldap(*args: str) -> None:
    p = run_script("ldap-up.sh", *args, timeout=240)
    assert p.returncode == 0, f"ldap-up.sh {args[0]} failed rc={p.returncode}: {p.stderr[-600:]}"


def login(stack: Stack, username: str, password: str):
    c = Client(stack.engine_url)
    return c, c.post(f"{API}/auth/login", {"username": username, "password": password})


def local_user(monkeypatch, name: str) -> tuple[str, str]:
    """A synthetic local account with a random password (handed to the admin CLI through the environment, never argv)."""
    password = secrets.token_hex(12) + "Aa1!"
    monkeypatch.setenv("D7_LOCAL_PASSWORD", password)
    admin("ensure-user", "--username", name, "--password-env", "D7_LOCAL_PASSWORD")
    return name, password


def user_rows(external_id: str) -> list[str]:
    return execute("select id || '|' || username || '|' || auth_source || '|' || (password_hash is null) from engine.users where external_id = :'x'",
                   x=external_id)


def backdate_recheck(username: str) -> None:
    execute("update engine.users set ad_checked_at = now() - interval '1 day' where username = :'u'", u=username)


def secrets_in_play() -> list[str]:
    env = ldap_env()
    return [env["CC_LDAP_USER_PASSWORD"], env["CC_LDAP_BIND_PASSWORD"], env["CC_LDAP_ADMIN_PASSWORD"], BIND_PASSWORD_FILE.read_text().strip()]


@pytest.fixture
def stack() -> Stack:
    return Stack()


@pytest.fixture
def directory():
    """Every test starts from, and leaves behind, the seed accounts and a clean set of AD users in the Engine."""
    env = ldap_env()
    ldap("reset")
    yield env
    ldap("start")      # back online if a test stopped it; a start is also a reset
    execute("""delete from engine.sessions where user_id in (select id from engine.users where auth_source = 'ad' or username like 'd7%');
               delete from engine.project_grants where user_id in (select id from engine.users where auth_source = 'ad' or username = 'carol');
               delete from engine.user_roles where user_id in (select id from engine.users where username like 'd7%');
               update engine.users set disabled = true where username like 'd7%' or username = 'carol';
               update engine.users set external_id = null, username = 'gone-' || id, disabled = true where auth_source = 'ad';""")


@pytest.fixture
def user_admin(stack, monkeypatch) -> Client:
    name, password = local_user(monkeypatch, f"d7admin{uuid4().hex[:8]}")
    admin("grant", "--username", name, "--role", "user_admin")
    c, r = login(stack, name, password)
    assert r.status == 200, f"user_admin login HTTP {r.status}"
    return c


# ---------------------------------------------------------------- D7-R11
def test_settings_page_is_for_user_admin_only(stack, directory, user_admin, tmp_path):  # D7-R11
    agent = stack.runner(register(tmp_path, "claude-ai01", [])["token_file"])
    for path, method, body in ((f"{API}/settings/auth", "GET", None), (f"{API}/settings/auth/test", "POST", {"username": "alice"})):
        assert Client(stack.engine_url).req(method, path, body).status == 401
        for role in ("operator", "owner", "viewer"):
            r = stack.engine_as(role).req(method, path, body)
            assert r.status == 403 and r.body["code"] == "forbidden", f"{role} {method} {path}: {r.status}"
        assert agent.req(method, path, body).status in (401, 403)   # §3.1: no agent token on user endpoints
    assert user_admin.get(f"{API}/settings/auth").status == 200


def test_settings_page_content_has_no_password(stack, directory, user_admin):  # D7-R11 (D7-006)
    r = user_admin.get(f"{API}/settings/auth")
    assert r.status == 200 and set(r.body) == {"enabled", "host", "certificate_expires_at", "bind_password"}
    assert (r.body["enabled"], r.body["host"], r.body["bind_password"]) == (True, directory["CC_LDAP_HOST"], "present")
    assert r.body["certificate_expires_at"] and r.body["certificate_expires_at"].endswith("Z")
    text = json.dumps(r.body)
    for secret in secrets_in_play():
        assert secret not in text


@pytest.mark.parametrize(("mode", "state"), [(0o644, "bad_mode"), (None, "missing")])
def test_settings_page_reports_the_password_file_state(mode, state, stack, directory, user_admin):  # D7-R11
    saved = BIND_PASSWORD_FILE.read_bytes()
    try:
        if mode is None:
            BIND_PASSWORD_FILE.unlink()
        else:
            BIND_PASSWORD_FILE.chmod(mode)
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
def test_connection_test_reports_each_step(stack, directory, user_admin):  # D7-R12
    url = f"{API}/settings/auth/test"
    r = user_admin.post(url, {"username": "alice"})
    assert r.status == 200 and r.body == {"ok": True, "steps": [{"step": "tls", "result": "pass", "detail": ""},
                                                                {"step": "bind", "result": "pass", "detail": ""},
                                                                {"step": "search", "result": "pass", "detail": ""}]}
    for name in ("CORP\\alice", "alice@cctest.invalid"):
        assert user_admin.post(url, {"username": name}).body["ok"] is True
    for name in ("nobody", "*", "a*", "alice)(|(sAMAccountName=*"):
        r = user_admin.post(url, {"username": name})
        assert r.status == 200 and r.body["ok"] is False
        assert [(s["step"], s["result"], s["detail"]) for s in r.body["steps"]] == [("tls", "pass", ""), ("bind", "pass", ""), ("search", "fail", "not_found")]
    for bad in ({}, {"username": ""}, {"username": "x" * 129}, {"username": "alice", "password": "x"}, {"username": 5}):
        assert user_admin.post(url, bad).status == 400
    assert execute("select count(*) from engine.audit where action = 'auth.ad_test' and object = 'settings:auth' and result = 'ok'")[0] != "0"
    ldap("stop")
    r = user_admin.post(url, {"username": "alice"})
    assert r.status == 200 and r.body["ok"] is False
    assert [(s["step"], s["result"]) for s in r.body["steps"]] == [("tls", "fail"), ("bind", "skipped"), ("search", "skipped")]
    text = json.dumps(r.body)
    for secret in secrets_in_play():
        assert secret not in text


# ---------------------------------------------------------------- D7-R13 (after the integrator wires auth.login to ad_login)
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
    assert c.get(f"{API}/projects").body["items"] == []
    assert c.get(f"{API}/projects/{project}/tasks").status == 404
    for spelling in ("alice@cctest.invalid", "CORP\\alice", "Alice"):
        _, again = login(stack, spelling, pw)
        assert again.status == 200
    assert user_rows(GUID["alice"]) == rows                                            # three spellings, one person
    admin("grant", "--username", "alice", "--project-id", project, "--role", "operator")
    c, _ = login(stack, "alice", pw)                                                   # a grant change may end earlier sessions (E7)
    assert [p["id"] for p in c.get(f"{API}/projects").body["items"]] == [project]


def test_d7_002_every_refusal_looks_the_same(stack, directory):  # D7-R13 / D7-002
    pw = directory["CC_LDAP_USER_PASSWORD"]
    answers = []
    for username, password in (("alice", "not-the-password-0001"), ("nobody", pw), ("dora", pw), ("*", pw), ("a*", pw),
                               ("alice)(|(sAMAccountName=*", pw), ("(alice)", pw), ("ali\\ce", pw), ("alice\u0000", pw)):
        c, r = login(stack, username, password)
        assert r.status == 401, f"{username!r}: HTTP {r.status}"
        assert c.get(f"{API}/me").status == 401
        answers.append((r.status, r.body["code"], r.body["message"]))
    assert len(set(answers)) == 1                                                      # wrong password, unknown, disabled, injection: one answer
    _, empty = login(stack, "alice", "")
    assert empty.status in (400, 401)                                                  # an empty password is refused before AD is asked
    assert execute("select count(*) from engine.users where auth_source = 'ad' and external_id is not null") == ["0"]   # nobody was created


def test_d7_003_untrusted_or_misnamed_server_is_refused(directory, tmp_path):  # D7-R13 / D7-003
    """The same adapter the Engine uses, from the host against the directory's loopback port. The certificate names
    `localhost`; 127.0.0.1 is not in it. There is no plain-LDAP listener to fall back to."""
    import time

    from cc_engine.domain import ad

    pw, port, tls = directory["CC_LDAP_USER_PASSWORD"], int(directory["CC_LDAP_PORT"]), Path(directory["CC_LDAP_TLS_DIR"])

    def settings(host: str, ca: Path | None):
        return ad.AdSettings(host=host, port=port, base_dn=directory["CC_LDAP_BASE_DN"], bind_dn=directory["CC_LDAP_BIND_DN"],
                             user_filter=directory["CC_LDAP_USER_FILTER"], ca_file=str(ca) if ca else None, secrets_dir=ROOT / ".state" / "secrets")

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


def test_d7_004_disabled_in_ad_ends_sessions_and_an_outage_does_not(stack, directory):  # D7-R13 / D7-004
    pw = directory["CC_LDAP_USER_PASSWORD"]
    erin, r = login(stack, "erin", pw)
    assert r.status == 200
    bob, r = login(stack, "bob", pw)
    assert r.status == 200
    ldap("set-uac", "erin", "514")
    assert erin.get(f"{API}/me").status == 200          # within the re-check period nothing is asked
    backdate_recheck("erin")
    assert erin.get(f"{API}/me").status == 401          # period over: AD says disabled, every session of erin is gone
    assert execute("select count(*) from engine.sessions s join engine.users u on u.id = s.user_id where u.username = 'erin'") == ["0"]
    assert login(stack, "erin", pw)[1].status == 401
    assert bob.get(f"{API}/me").status == 200
    ldap("stop")
    backdate_recheck("bob")
    assert bob.get(f"{API}/me").status == 200           # AD offline: the session lives on until its own expiry
    assert bob.get(f"{API}/me").status == 200
    offline = login(stack, "alice", pw)[1]
    assert offline.status not in (200, 401)             # a new AD login fails, and not as "wrong password"
    assert "AD" in offline.body["message"]
    assert stack.engine_as("operator").get(f"{API}/me").status == 200    # local accounts still log in
    ldap("start")
    ldap("delete", "bob")
    backdate_recheck("bob")
    assert bob.get(f"{API}/me").status == 401           # deleted in AD: same as disabled


def test_d7_005_local_name_wins_and_a_rename_keeps_the_user(stack, directory, monkeypatch):  # D7-R13 / D7-005
    pw = directory["CC_LDAP_USER_PASSWORD"]
    _, local_pw = local_user(monkeypatch, "carol")
    execute("update engine.users set disabled = false where username = 'carol'")
    assert login(stack, "carol", pw)[1].status == 401                 # the directory's carol never takes the local name over
    assert login(stack, "CORP\\carol", pw)[1].status == 401
    assert login(stack, "carol", local_pw)[1].status == 200
    assert user_rows(GUID["carol"]) == []
    assert execute("select auth_source from engine.users where username = 'carol'") == ["local"]

    assert login(stack, "erin", pw)[1].status == 200
    before = user_rows(GUID["erin"])
    ldap("rename", "erin", "erin2")
    assert login(stack, "erin", pw)[1].status == 401
    c, r = login(stack, "erin2", pw)
    assert r.status == 200 and c.get(f"{API}/me").body["username"] == "erin2"
    after = user_rows(GUID["erin"])
    assert len(after) == 1 and after[0].split("|")[0] == before[0].split("|")[0]      # same engine.users row


def test_d7_006_no_password_in_audit_or_users(stack, directory, user_admin):  # D7-R13 / D7-006
    pw = directory["CC_LDAP_USER_PASSWORD"]
    marker = f"d7-typed-{uuid4().hex}"
    assert login(stack, "alice", pw)[1].status == 200
    assert login(stack, "alice", marker)[1].status == 401
    user_admin.post(f"{API}/settings/auth/test", {"username": "alice"})
    for secret in [marker, *secrets_in_play()]:
        assert execute("select count(*) from engine.audit where concat_ws(' ', actor, action, object, result) like '%' || :'s' || '%'", s=secret) == ["0"]
        assert execute("""select count(*) from engine.users
                          where concat_ws(' ', username, password_hash, display_name, email, external_id) like '%' || :'s' || '%'""", s=secret) == ["0"]
    logs = subprocess.run(["docker", "logs", "--since", "10m", f"{stack.env['CC_STACK_NAME']}-engine-1"], capture_output=True, text=True, check=False)
    assert logs.returncode == 0
    for secret in [marker, *secrets_in_play()]:
        assert secret not in logs.stdout + logs.stderr
