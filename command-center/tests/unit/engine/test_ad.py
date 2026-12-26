"""ADR-0023 §2.1/§2.4 (package E4, cases D7-R1..R6, R10): the AD adapter against an in-memory directory. No socket is opened."""
from __future__ import annotations

import inspect
import logging
import os
import ssl
import uuid
from dataclasses import fields
from datetime import UTC, datetime
from pathlib import Path

import pytest

BASE = "dc=corp,dc=example"
SVC_DN = "cn=svc-cc,ou=service," + BASE
SVC_PW = "svc-Secret-7781"
ALICE_PW = "alice-Secret-4410"
ALICE_GUID = uuid.UUID("11111111-2222-3333-4444-555555555555")
BOB_GUID = uuid.UUID("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")


def person(name: str, guid: uuid.UUID, uac: int = 512, given: str = "", sn: str = "", mail: str = "") -> dict[str, list[bytes]]:
    attrs = {"objectClass": [b"top", b"person", b"user"], "sAMAccountName": [name.encode()], "objectGUID": [guid.bytes_le],
             "userAccountControl": [str(uac).encode()]}
    for key, value in (("givenName", given), ("sn", sn), ("mail", mail)):
        if value:
            attrs[key] = [value.encode()]
    return attrs


# ---- a small RFC 4515 evaluator, so that an unescaped `*` or `)` in the account name really would match other people
def _unescape(value: str) -> bytes:
    out, i = bytearray(), 0
    while i < len(value):
        if value[i] == "\\":
            out.append(int(value[i + 1:i + 3], 16))
            i += 3
        else:
            out += value[i].encode()
            i += 1
    return bytes(out)


def _parse(s: str, i: int = 0):
    if s[i] != "(":
        raise ValueError("malformed filter")
    if s[i + 1] in "&|":
        op, i, kids = s[i + 1], i + 2, []
        while s[i] == "(":
            kid, i = _parse(s, i)
            kids.append(kid)
        if s[i] != ")":
            raise ValueError("malformed filter")
        return (op, kids), i + 1
    if s[i + 1] == "!":
        kid, i = _parse(s, i + 2)
        if s[i] != ")":
            raise ValueError("malformed filter")
        return ("!", kid), i + 1
    j = s.index(")", i)
    attr, eq, value = s[i + 1:j].partition("=")
    if not eq or "(" in value:
        raise ValueError("malformed filter")
    return ("=", attr, value), j + 1


def _eval(node, attrs: dict[str, list[bytes]]) -> bool:
    if node[0] == "&":
        return all(_eval(k, attrs) for k in node[1])
    if node[0] == "|":
        return any(_eval(k, attrs) for k in node[1])
    if node[0] == "!":
        return not _eval(node[1], attrs)
    _, attr, value = node
    name, _, rule = attr.partition(":")
    have = next((v for k, v in attrs.items() if k.lower() == name.lower()), [])
    if rule == "1.2.840.113556.1.4.803:":   # AD bitwise AND
        return any(int(v) & int(value) == int(value) for v in have)
    binary = name.lower() == "objectguid"
    parts = [_unescape(p) if binary else _unescape(p).lower() for p in value.split("*")]
    for raw in have:
        v = raw if binary else raw.lower()
        if len(parts) == 1:
            if v == parts[0]:
                return True
        elif v.startswith(parts[0]) and v.endswith(parts[-1]) and all(p in v for p in parts[1:-1]):
            return True
    return False


def matches(ldap_filter: str, attrs: dict[str, list[bytes]]) -> bool:
    node, end = _parse(ldap_filter)
    if end != len(ldap_filter):
        raise ValueError("malformed filter")
    return _eval(node, attrs)


class FakeDirectory:
    """An in-memory directory with the adapter's connection-factory signature: connect(settings, bind_dn, password)."""

    def __init__(self) -> None:
        self.entries: dict[str, dict[str, list[bytes]]] = {
            f"cn=Alice Liddell,ou=people,{BASE}": person("alice", ALICE_GUID, given="Alice", sn="Liddell", mail="alice@corp.example"),
            f"cn=Bob,ou=people,{BASE}": person("bob", BOB_GUID, given="Bob", sn="Builder", mail="bob@corp.example"),
        }
        self.passwords = {SVC_DN: SVC_PW, f"cn=Alice Liddell,ou=people,{BASE}": ALICE_PW, f"cn=Bob,ou=people,{BASE}": "bob-Secret-9902"}
        self.down = False
        self.truncated = False                  # the server cut the search short (size / time / admin limit)
        self.on_connect = lambda bind_dn: None  # called for every connection attempt (tests move a clock or block here)
        self.on_search = lambda: None
        self.binds: list[str | None] = []
        self.bind_passwords: list[str | None] = []
        self.filters: list[str] = []
        self.open = 0

    def connect(self, settings, bind_dn, password):
        from cc_engine.domain import ad

        self.binds.append(bind_dn)
        self.bind_passwords.append(password)
        self.on_connect(bind_dn)
        if self.down:
            raise ad.AdUnavailable("connect")
        if bind_dn is not None and (not password or self.passwords.get(bind_dn) != password):
            raise ad.BindRejected()
        self.open += 1
        return _Session(self)


class _Session:
    def __init__(self, directory: FakeDirectory) -> None:
        self.directory = directory

    def search(self, base_dn, ldap_filter, attributes):
        from cc_engine.domain import ad

        self.directory.filters.append(ldap_filter)
        self.directory.on_search()
        if self.directory.truncated:
            raise ad.SearchIncomplete()
        return [(dn, {k: v for k, v in attrs.items() if k in attributes})
                for dn, attrs in self.directory.entries.items() if dn.endswith(base_dn) and matches(ldap_filter, attrs)]

    def close(self) -> None:
        self.directory.open -= 1


def make_settings(tmp_path: Path, **over):
    from cc_engine.domain import ad

    d = tmp_path / "ad"
    d.mkdir(exist_ok=True)
    f = d / "bind_password"
    if not f.exists():
        f.write_text(SVC_PW + "\n")
        f.chmod(0o640)
    return ad.AdSettings(**{"host": "dc1.corp.example", "base_dn": BASE, "bind_dn": SVC_DN, "user_filter": "(objectClass=user)",
                            "secrets_dir": tmp_path, **over})


@pytest.fixture
def directory() -> FakeDirectory:
    return FakeDirectory()


@pytest.fixture
def settings(tmp_path):
    return make_settings(tmp_path)


# ---------------------------------------------------------------- D7-R1
@pytest.mark.parametrize("typed", ["alice", "alice@corp.example", "CORP\\alice", "  Alice ", "ALICE@CORP.EXAMPLE", "corp\\Alice"])
def test_normalize_three_spellings(typed):  # D7-R1
    from cc_engine.domain import ad

    assert ad.normalize(typed) == "alice"


@pytest.mark.parametrize("typed", ["", "   ", "CORP\\", "@corp.example"])
def test_normalize_empty(typed):  # D7-R1
    from cc_engine.domain import ad

    assert ad.normalize(typed) == ""


@pytest.mark.parametrize("typed", ["alice", "alice@corp.example", "CORP\\alice"])
def test_three_spellings_are_one_person(typed, settings, directory):  # D7-R1 (D7-001)
    from cc_engine.domain import ad

    who = ad.authenticate(settings, typed, ALICE_PW, connect=directory.connect)
    assert who == ad.AdIdentity(external_id=str(ALICE_GUID), username="alice", display_name="Alice Liddell", email="alice@corp.example")
    assert directory.open == 0   # every connection was closed


# ---------------------------------------------------------------- D7-R2
def test_escape_filter():  # D7-R2
    from cc_engine.domain import ad

    assert ad.escape_filter("a*b(c)d\\e\x00f") == "a\\2ab\\28c\\29d\\5ce\\00f"
    assert ad.escape_filter("alice") == "alice"
    assert ad.escape_filter("王小明") == "王小明"
    for ch in "*()\\\x00":
        assert ch not in ad.escape_filter(f"x{ch}y")[1:-1].replace("\\2a", "").replace("\\28", "").replace("\\29", "").replace("\\5c", "").replace("\\00", "")


@pytest.mark.parametrize("typed", ["*", "a*", "al*ce", "alice)(|(sAMAccountName=*", "*)(objectClass=*", "alice)(objectClass=user", "(alice)",
                                   "alice\x00", "\x00", "al\\2aice", "bob)(!(sAMAccountName=nobody"])
def test_filter_characters_find_nobody_else(typed, settings, directory):  # D7-R2 (D7-002)
    from cc_engine.domain import ad

    for password in (ALICE_PW, "bob-Secret-9902"):
        assert ad.authenticate(settings, typed, password, connect=directory.connect) is None
    for flt in directory.filters:   # the filter stayed well-formed and matched no entry at all
        assert [dn for dn, attrs in directory.entries.items() if matches(flt, attrs)] == []
    assert directory.filters, "the account name was looked up (and found nobody), not rejected before the search"


def test_special_characters_match_only_the_literal_account(settings, directory):  # D7-R2
    from cc_engine.domain import ad

    dn = f"cn=Star,ou=people,{BASE}"
    directory.entries[dn] = person("a*(x)", uuid.UUID(int=7))
    directory.passwords[dn] = "star-Secret-1234"
    who = ad.authenticate(settings, "a*(x)", "star-Secret-1234", connect=directory.connect)
    assert who is not None and who.username == "a*(x)" and who.external_id == str(uuid.UUID(int=7))


# ---------------------------------------------------------------- D7-R3
@pytest.mark.parametrize("password", ["", None])
def test_empty_password_never_reaches_the_directory(password, settings, directory):  # D7-R3
    from cc_engine.domain import ad

    assert ad.authenticate(settings, "alice", password, connect=directory.connect) is None
    assert directory.binds == [] and directory.filters == []


def test_default_factory_never_sends_an_empty_password_bind(settings, monkeypatch):  # D7-R3
    from cc_engine.domain import ad

    made = []
    monkeypatch.setattr(ad.ldap3, "Connection", lambda *a, **k: made.append((a, k)))
    with pytest.raises(ad.BindRejected):
        ad.ldap_connect(settings, "cn=Alice Liddell,ou=people," + BASE, "")
    assert made == []


# ---------------------------------------------------------------- D7-R4
def _zero(d: FakeDirectory) -> tuple[str, str]:
    return "nobody", ALICE_PW


def _two(d: FakeDirectory) -> tuple[str, str]:
    dn = f"cn=Alice Twin,ou=other,{BASE}"
    d.entries[dn] = person("alice", uuid.UUID(int=9))
    d.passwords[dn] = ALICE_PW
    return "alice", ALICE_PW


def _wrong_password(d: FakeDirectory) -> tuple[str, str]:
    return "alice", "not-her-password"


def _disabled(d: FakeDirectory) -> tuple[str, str]:
    d.entries[f"cn=Alice Liddell,ou=people,{BASE}"]["userAccountControl"] = [b"514"]
    return "alice", ALICE_PW


def _no_guid(d: FakeDirectory) -> tuple[str, str]:
    del d.entries[f"cn=Alice Liddell,ou=people,{BASE}"]["objectGUID"]
    return "alice", ALICE_PW


FAILURES = [_zero, _two, _wrong_password, _disabled, _no_guid]


@pytest.mark.parametrize("arrange", FAILURES, ids=lambda f: f.__name__.strip("_"))
def test_failures_are_indistinguishable(arrange, settings, directory, caplog):  # D7-R4
    from cc_engine.domain import ad

    caplog.set_level(logging.DEBUG)
    username, password = arrange(directory)
    assert ad.authenticate(settings, username, password, connect=directory.connect) is None   # same value, no exception
    assert caplog.records == []     # nothing that tells the cases apart is logged either
    assert directory.open == 0


def test_disabled_account_is_refused_even_when_the_filter_lets_it_through(settings, directory):  # D7-R4
    from cc_engine.domain import ad

    _disabled(directory)
    assert ad.authenticate(settings, "alice", ALICE_PW, connect=directory.connect) is None
    assert directory.binds == [SVC_DN]     # her password was never sent


def test_default_filter_excludes_disabled_accounts(tmp_path, directory):  # D7-R4 (ADR-0023 §1 篩選)
    from cc_engine.domain import ad

    s = make_settings(tmp_path, user_filter=ad.DEFAULT_USER_FILTER)
    for attrs in directory.entries.values():
        attrs["objectCategory"] = [b"person"]
    assert ad.authenticate(s, "alice", ALICE_PW, connect=directory.connect) is not None
    _disabled(directory)
    assert ad.authenticate(s, "alice", ALICE_PW, connect=directory.connect) is None
    assert matches(directory.filters[-1], directory.entries[f"cn=Alice Liddell,ou=people,{BASE}"]) is False


# ---------------------------------------------------------------- D7-R5
def test_tls_is_ldaps_with_certificate_and_hostname_checks(settings):  # D7-R5 (D7-003)
    from cc_engine.domain import ad

    ctx = ad.ssl_context(settings)
    assert ctx.verify_mode == ssl.CERT_REQUIRED and ctx.check_hostname is True
    assert ctx.minimum_version >= ssl.TLSVersion.TLSv1_2
    server = ad.ldap_server(settings)
    assert server.ssl is True and server.port == 636 and server.host == "dc1.corp.example"
    assert server.connect_timeout == 10
    assert server.tls.validate == ssl.CERT_REQUIRED


def test_tls_wrap_uses_the_verifying_context_with_the_server_name(settings):  # D7-R5
    from cc_engine.domain import ad

    server = ad.ldap_server(settings)
    seen = {}

    class Ctx:
        def wrap_socket(self, sock, **kw):
            seen.update(kw, sock=sock)
            return "wrapped"

    plain = FakeSocket()

    class Conn:
        socket = plain

    conn = Conn()
    conn.server = server
    server.tls._context = Ctx()
    server.tls.wrap_socket(conn, do_handshake=True)
    assert seen == {"sock": plain, "server_hostname": "dc1.corp.example", "server_side": False, "do_handshake_on_connect": True}
    assert conn.socket == "wrapped"
    assert plain.timeouts == [10]      # RE4-6: the handshake runs under what is left of the budget (all of it here)


def test_private_ca_is_the_only_trust_root(tmp_path):  # D7-R5
    from cc_engine.domain import ad

    with pytest.raises(OSError):   # a configured CA file that is missing is an error, never a fall back to other roots
        ad.ssl_context(make_settings(tmp_path, ca_file=str(tmp_path / "missing-ca.crt")))


def test_nothing_can_switch_verification_off(tmp_path, monkeypatch):  # D7-R5
    from cc_engine.domain import ad

    names = {f.name for f in fields(ad.AdSettings)}
    assert not [n for n in names if any(w in n for w in ("verify", "insecure", "ssl", "tls", "starttls", "scheme", "validate"))]
    assert list(inspect.signature(ad.authenticate).parameters) == ["settings", "username", "password", "connect"]
    assert list(inspect.signature(ad.ldap_connect).parameters) == ["settings", "bind_dn", "password"]
    assert list(inspect.signature(ad.ssl_context).parameters) == ["settings"]
    env = {"CC_AD_HOST": "dc1.corp.example", "CC_AD_BASE_DN": BASE, "CC_AD_BIND_DN": SVC_DN, "CC_SECRETS_DIR": str(tmp_path),
           "CC_AD_TLS_VERIFY": "0", "CC_AD_INSECURE": "1", "CC_AD_USE_SSL": "0", "CC_AD_SKIP_VERIFY": "1", "CC_AD_CHECK_HOSTNAME": "0",
           "CC_AD_SCHEME": "ldap", "CC_AD_STARTTLS": "1"}
    s = ad.settings_from_env(env)
    assert s is not None
    ctx, server = ad.ssl_context(s), ad.ldap_server(s)
    assert ctx.verify_mode == ssl.CERT_REQUIRED and ctx.check_hostname is True and server.ssl is True


@pytest.mark.parametrize("host", ["ldap://dc1.corp.example", "ldaps://dc1.corp.example", "dc1.corp.example:389", "dc1 corp", "dc1/x", ""])
def test_host_is_a_bare_name_so_no_scheme_can_select_plain_ldap(host, tmp_path):  # D7-R5 (D7-003: 不退回明文 LDAP)
    from cc_engine.domain import ad

    env = {"CC_AD_HOST": host, "CC_AD_BASE_DN": BASE, "CC_AD_BIND_DN": SVC_DN, "CC_SECRETS_DIR": str(tmp_path)}
    assert ad.settings_from_env(env) is None
    if host:
        with pytest.raises(ad.AdUnavailable):
            ad.ldap_server(make_settings(tmp_path, host=host))


@pytest.mark.parametrize(("given", "expected"), [(None, 10), ("3", 3), ("10", 10), ("60", 10), ("0", 10), ("-5", 10), ("abc", 10)])
def test_timeout_is_at_most_ten_seconds(given, expected, tmp_path):  # D7-R5
    from cc_engine.domain import ad

    env = {"CC_AD_HOST": "dc1.corp.example", "CC_AD_BASE_DN": BASE, "CC_AD_BIND_DN": SVC_DN, "CC_SECRETS_DIR": str(tmp_path)}
    if given is not None:
        env["CC_AD_TIMEOUT_S"] = given
    s = ad.settings_from_env(env)
    assert s is not None and s.timeout_s == expected
    assert ad.ldap_server(s).connect_timeout == expected


class FakeSocket:
    def __init__(self) -> None:
        self.timeouts: list[float] = []

    def settimeout(self, value: float) -> None:
        self.timeouts.append(value)


class RecordingConnection:
    """Stands in for ldap3.Connection: records how the default factory builds and drives it."""

    made: list[RecordingConnection] = []
    open_error: Exception | None = None
    bind_ok = True
    bind_code = 49
    search_code = 0
    search_response: list | None = None
    on_open = staticmethod(lambda: None)
    on_search = staticmethod(lambda: None)

    def __init__(self, server, **kw) -> None:
        self.server, self.kw, self.calls = server, kw, []
        self.result = {"result": 0}
        self.response = []
        self.socket = FakeSocket()
        RecordingConnection.made.append(self)

    def open(self) -> None:
        self.calls.append("open")
        RecordingConnection.on_open()
        if RecordingConnection.open_error is not None:
            raise RecordingConnection.open_error

    def bind(self) -> bool:
        self.calls.append("bind")
        self.result = {"result": 0 if RecordingConnection.bind_ok else RecordingConnection.bind_code}
        return RecordingConnection.bind_ok

    def search(self, base, flt, **kw) -> bool:
        self.calls.append(("search", base, flt, kw))
        RecordingConnection.on_search()
        self.result = {"result": RecordingConnection.search_code}
        if RecordingConnection.search_response is not None:
            self.response = RecordingConnection.search_response
        return RecordingConnection.search_code == 0

    def unbind(self) -> None:
        self.calls.append("unbind")


@pytest.fixture
def recorded(monkeypatch):
    from cc_engine.domain import ad

    RecordingConnection.made, RecordingConnection.open_error, RecordingConnection.bind_ok, RecordingConnection.bind_code = [], None, True, 49
    monkeypatch.setattr(RecordingConnection, "search_code", 0)
    monkeypatch.setattr(RecordingConnection, "search_response", None)
    monkeypatch.setattr(RecordingConnection, "on_open", staticmethod(lambda: None))
    monkeypatch.setattr(RecordingConnection, "on_search", staticmethod(lambda: None))
    monkeypatch.setattr(ad.ldap3, "Connection", RecordingConnection)
    return RecordingConnection


def test_default_factory_connection_settings(settings, recorded):  # D7-R5
    import ldap3
    from cc_engine.domain import ad

    d = ad.ldap_connect(settings, SVC_DN, SVC_PW)
    c = recorded.made[0]
    assert c.server.ssl is True and c.server.connect_timeout == 10
    assert c.kw["receive_timeout"] == 10 and c.kw["auto_referrals"] is False and c.kw["authentication"] == ldap3.SIMPLE
    assert c.kw["auto_bind"] in (False, ldap3.AUTO_BIND_NONE) and c.kw["user"] == SVC_DN
    assert c.calls == ["open", "bind"]
    c.response = [{"type": "searchResRef", "uri": ["ldaps://elsewhere.example/"]},
                  {"type": "searchResEntry", "dn": "cn=A," + BASE, "raw_attributes": {"sAMAccountName": [b"alice"]}}]
    assert d.search(BASE, "(sAMAccountName=alice)", ["sAMAccountName"]) == [("cn=A," + BASE, {"sAMAccountName": [b"alice"]})]
    assert c.calls[-1][3]["size_limit"] == 2 and c.calls[-1][3]["time_limit"] == 10
    d.close()
    assert c.calls[-1] == "unbind"


def test_default_factory_opens_without_bind_for_the_tls_probe(settings, recorded):  # D7-R5 / D7-R12
    from cc_engine.domain import ad

    ad.ldap_connect(settings, None, None)
    assert recorded.made[0].calls == ["open"]


# ---------------------------------------------------------------- D7-R6
def test_unreachable_directory_raises_ad_unavailable(settings, directory):  # D7-R6
    from cc_engine.domain import ad

    directory.down = True
    with pytest.raises(ad.AdUnavailable):
        ad.authenticate(settings, "alice", ALICE_PW, connect=directory.connect)


def _errors():
    from ldap3.core.exceptions import LDAPCertificateError, LDAPSocketOpenError, LDAPSocketReceiveError

    return [LDAPSocketOpenError("socket connection error"), LDAPSocketReceiveError("timed out"), LDAPCertificateError("name mismatch"),
            ssl.SSLCertVerificationError("certificate verify failed: unable to get local issuer certificate"),
            ssl.SSLCertVerificationError("Hostname mismatch, certificate is not valid for 'dc1.corp.example'"),
            TimeoutError("timed out"), ConnectionRefusedError("refused"), OSError("no route to host")]


@pytest.mark.parametrize("index", range(8))
def test_default_factory_maps_network_and_tls_failures(index, settings, recorded):  # D7-R6 (D7-003: 憑證不被信任或主機名不符 → 拒絕連線)
    from cc_engine.domain import ad

    recorded.open_error = _errors()[index]
    with pytest.raises(ad.AdUnavailable):
        ad.ldap_connect(settings, SVC_DN, SVC_PW)
    assert "bind" not in recorded.made[0].calls   # no credential is sent over a connection that failed verification


def test_rejected_credentials_versus_other_bind_failures(settings, recorded):  # D7-R4 / D7-R6
    from cc_engine.domain import ad

    recorded.bind_ok = False
    with pytest.raises(ad.BindRejected):
        ad.ldap_connect(settings, SVC_DN, "wrong")
    recorded.bind_code = 52   # unavailable
    with pytest.raises(ad.AdUnavailable):
        ad.ldap_connect(settings, SVC_DN, "wrong")


def test_query_account_problems_are_ad_unavailable(tmp_path, directory):  # D7-R6
    from cc_engine.domain import ad

    s = make_settings(tmp_path)
    directory.passwords[SVC_DN] = "rotated-elsewhere"
    with pytest.raises(ad.AdUnavailable):   # the query account is rejected: not the user's fault
        ad.authenticate(s, "alice", ALICE_PW, connect=directory.connect)
    directory.passwords[SVC_DN] = SVC_PW
    (tmp_path / "ad" / "bind_password").unlink()
    with pytest.raises(ad.AdUnavailable):
        ad.authenticate(s, "alice", ALICE_PW, connect=directory.connect)


# ---------------------------------------------------------------- settings (ADR-0023 §2.4)
def test_settings_from_env(tmp_path):  # §3.3
    from cc_engine.domain import ad

    assert ad.settings_from_env({}) is None
    assert ad.settings_from_env({"CC_AD_BASE_DN": BASE}) is None
    full = {"CC_AD_HOST": "dc1.corp.example", "CC_AD_PORT": "3269", "CC_AD_BASE_DN": BASE, "CC_AD_BIND_DN": SVC_DN,
            "CC_AD_USER_FILTER": "(objectClass=person)", "CC_AD_ATTR_LOGIN": "uid", "CC_AD_ATTR_GIVEN_NAME": "gn", "CC_AD_ATTR_SURNAME": "surname",
            "CC_AD_ATTR_MAIL": "email", "CC_AD_TIMEOUT_S": "5", "CC_AD_AUTO_CREATE": "0", "CC_AD_CA_FILE": "/run/cc/ad-ca.crt",
            "CC_AD_RECHECK_S": "60", "CC_SECRETS_DIR": str(tmp_path)}
    s = ad.settings_from_env(full)
    assert s == ad.AdSettings(host="dc1.corp.example", port=3269, base_dn=BASE, bind_dn=SVC_DN, user_filter="(objectClass=person)", attr_login="uid",
                              attr_given_name="gn", attr_surname="surname", attr_mail="email", timeout_s=5, auto_create=False,
                              ca_file="/run/cc/ad-ca.crt", recheck_s=60, secrets_dir=tmp_path)
    d = ad.settings_from_env({"CC_AD_HOST": "dc1.corp.example", "CC_AD_BASE_DN": BASE, "CC_AD_BIND_DN": SVC_DN})
    assert d is not None and (d.port, d.timeout_s, d.auto_create, d.recheck_s, d.attr_login) == (636, 10, True, 900, "sAMAccountName")
    assert d.user_filter == ad.DEFAULT_USER_FILTER and d.secrets_dir == Path("/run/cc/secrets") and d.ca_file is None
    for broken in ({"CC_AD_BASE_DN": ""}, {"CC_AD_BIND_DN": ""}, {"CC_AD_USER_FILTER": "objectClass=user"}, {"CC_AD_ATTR_LOGIN": "x)(y"},
                   {"CC_AD_PORT": "abc"}, {"CC_AD_USER_FILTER": "(a=b))(c=d"}):
        assert ad.settings_from_env({**full, **broken}) is None   # half a configuration is no configuration
    assert ad.settings_from_env(os.environ if "CC_AD_HOST" not in os.environ else {}) is None


@pytest.mark.parametrize(("mode", "state"), [(0o600, "present"), (0o640, "present"), (0o644, "bad_mode"), (0o604, "bad_mode"), (None, "missing")])
def test_bind_password_file(mode, state, tmp_path, directory):  # §3.3: world-readable 時拒用
    from cc_engine.domain import ad

    s = make_settings(tmp_path)
    f = tmp_path / "ad" / "bind_password"
    if mode is None:
        f.unlink()
    else:
        f.chmod(mode)
    assert ad.bind_password_state(tmp_path) == state
    if state == "present":
        assert ad.authenticate(s, "alice", ALICE_PW, connect=directory.connect) is not None
    else:
        with pytest.raises(ad.AdUnavailable):
            ad.authenticate(s, "alice", ALICE_PW, connect=directory.connect)
        assert directory.binds == []


def test_bind_password_symlink_is_refused(tmp_path):  # §3.3
    from cc_engine.domain import ad

    make_settings(tmp_path)
    f = tmp_path / "ad" / "bind_password"
    real = tmp_path / "elsewhere"
    f.rename(real)
    f.symlink_to(real)
    assert ad.bind_password_state(tmp_path) == "bad_mode"


# ---------------------------------------------------------------- lookup (for D7-R9) and probe (for D7-R12)
def test_lookup_by_object_guid(settings, directory):  # D7-R9 support
    from cc_engine.domain import ad

    who = ad.lookup(settings, str(ALICE_GUID), connect=directory.connect)
    assert who is not None and who.username == "alice"
    directory.entries[f"cn=Alice Liddell,ou=people,{BASE}"]["sAMAccountName"] = [b"alicia"]   # renamed in AD, same objectGUID
    assert ad.lookup(settings, str(ALICE_GUID), connect=directory.connect).username == "alicia"
    _disabled(directory)
    assert ad.lookup(settings, str(ALICE_GUID), connect=directory.connect) is None
    assert ad.lookup(settings, str(uuid.UUID(int=99)), connect=directory.connect) is None
    assert ad.lookup(settings, "not-a-guid", connect=directory.connect) is None
    assert directory.binds.count(SVC_DN) == 4 and set(directory.binds) == {SVC_DN}   # only the query account, never a user bind
    directory.down = True
    with pytest.raises(ad.AdUnavailable):
        ad.lookup(settings, str(ALICE_GUID), connect=directory.connect)


def test_probe_reports_each_step(tmp_path, directory):  # D7-R12
    from cc_engine.domain import ad

    s = make_settings(tmp_path)
    steps = ad.probe(s, "CORP\\alice", connect=directory.connect)
    assert [(x["step"], x["result"]) for x in steps] == [("tls", "pass"), ("bind", "pass"), ("search", "pass")]
    assert [(x["step"], x["result"]) for x in ad.probe(s, "nobody", connect=directory.connect)] == [("tls", "pass"), ("bind", "pass"), ("search", "fail")]
    assert [(x["step"], x["result"]) for x in ad.probe(s, "*", connect=directory.connect)] == [("tls", "pass"), ("bind", "pass"), ("search", "fail")]
    directory.passwords[SVC_DN] = "rotated"
    assert [(x["step"], x["result"]) for x in ad.probe(s, "alice", connect=directory.connect)] == [("tls", "pass"), ("bind", "fail"), ("search", "skipped")]
    (tmp_path / "ad" / "bind_password").chmod(0o644)
    steps = ad.probe(s, "alice", connect=directory.connect)
    assert [(x["step"], x["result"]) for x in steps] == [("tls", "pass"), ("bind", "fail"), ("search", "skipped")]
    assert steps[1]["detail"] == "bind_password_bad_mode"
    directory.down = True
    assert [(x["step"], x["result"]) for x in ad.probe(s, "alice", connect=directory.connect)] == [("tls", "fail"), ("bind", "skipped"), ("search", "skipped")]
    assert directory.open == 0
    assert SVC_PW not in repr(steps) and all(set(x) == {"step", "result", "detail"} for x in steps)


def test_certificate_expiry(settings):  # D7-R11 support
    from cc_engine.domain import ad

    assert ad.certificate_expiry(settings, fetch=lambda s: "Sep 23 08:15:00 2027 GMT") == datetime(2027, 9, 23, 8, 15, tzinfo=UTC)

    def down(s):
        raise ssl.SSLCertVerificationError("certificate verify failed")

    assert ad.certificate_expiry(settings, fetch=down) is None


# ---------------------------------------------------------------- D7-R10
def test_password_never_leaves_the_bind(settings, directory, recorded, caplog):  # D7-R10 (D7-006)
    from cc_engine.domain import ad
    from ldap3.core.exceptions import LDAPSocketOpenError

    caplog.set_level(logging.DEBUG)
    who = ad.authenticate(settings, "alice", ALICE_PW, connect=directory.connect)
    assert ALICE_PW not in repr(who) and SVC_PW not in repr(who) and SVC_PW not in repr(settings)
    # a library error that quotes the credentials must not surface in our exception
    recorded.open_error = LDAPSocketOpenError(f"Connection(user='{SVC_DN}', password='{SVC_PW}') failed for {ALICE_PW}")
    seen = []
    for dn, pw in ((SVC_DN, SVC_PW), ("cn=Alice Liddell,ou=people," + BASE, ALICE_PW)):
        with pytest.raises(ad.AdUnavailable) as e:
            ad.ldap_connect(settings, dn, pw)
        seen.append(e.value)
    with pytest.raises(ad.AdUnavailable) as e:
        ad.authenticate(settings, "alice", ALICE_PW)   # default factory, patched connection
    seen.append(e.value)
    for err in seen:
        text = f"{err!s} {err!r} {err.args!r} {err.__cause__!r}"
        assert ALICE_PW not in text and SVC_PW not in text
        assert err.__suppress_context__ is True      # a traceback of ours does not print the library's message
    logged = " ".join(f"{r.getMessage()} {r.args!r}" for r in caplog.records)
    assert ALICE_PW not in logged and SVC_PW not in logged
    recorded.open_error = None
    d = ad.ldap_connect(settings, SVC_DN, SVC_PW)
    assert SVC_PW not in repr(d) and SVC_PW not in str(d)


# ---------------------------------------------------------------- the test directory's seed (deploy/s1/ldap, for D7-R13)
def test_seed_accounts_are_usable_and_hold_no_password():  # D7-R13 support
    import base64

    from cc_engine.domain import ad

    root = Path(__file__).resolve().parents[3] / "deploy" / "s1" / "ldap"
    people: dict[str, dict[str, list[bytes]]] = {}
    for block in (root / "users.ldif").read_text().split("\n\n"):
        lines = [ln for ln in block.splitlines() if ln and not ln.startswith("#")]
        if not lines or "ou=people," not in lines[0] or not lines[0].startswith("dn: cn="):
            continue
        attrs: dict[str, list[bytes]] = {}
        for ln in lines[1:]:
            key, _, value = ln.partition(":")
            attrs.setdefault(key, []).append(base64.b64decode(value[1:].strip()) if value.startswith(":") else value.strip().encode())
        assert attrs["userPassword"] == [b"@USER_HASH@"]          # a placeholder, filled at container start from a generated password
        people[attrs["sAMAccountName"][0].decode()] = attrs
    assert set(people) == {"alice", "bob", "carol", "dora", "erin"}
    s = ad.AdSettings(host="ldap.ccs1.test", base_dn="ou=people,dc=cctest,dc=invalid", bind_dn="cn=svc-cc,ou=service,dc=cctest,dc=invalid")
    identities = {name: ad._identity(s, attrs) for name, attrs in people.items()}
    assert identities["dora"] is None                              # userAccountControl 514
    enabled = [identities[n] for n in ("alice", "bob", "carol", "erin")]
    assert all(i is not None and i.email and i.display_name for i in enabled)
    assert len({a["objectGUID"][0] for a in people.values()}) == 5 and all(len(a["objectGUID"][0]) == 16 for a in people.values())
    assert identities["alice"].external_id == "11111111-1111-1111-1111-111111111111"
    compose = (root / "compose.yml").read_text()
    assert "389" not in compose and ":636" in compose and "127.0.0.1:" in compose   # LDAPS only, loopback only
    assert "ldaps:///" in (root / "entrypoint.sh").read_text() and "ldap:///" not in (root / "entrypoint.sh").read_text()


# ---------------------------------------------------------------- D7-R11 / D7-R12: response shapes of /settings/auth (the HTTP part is in integration_p2)
def test_settings_page_shape(tmp_path):  # D7-R11
    from cc_engine.api import p2_auth

    s = make_settings(tmp_path)
    page = p2_auth.settings_json(s, Path("/nonexistent"), expiry=lambda _: datetime(2027, 9, 23, 8, 15, tzinfo=UTC))
    assert page == {"enabled": True, "host": "dc1.corp.example", "certificate_expires_at": "2027-09-23T08:15:00.000Z", "bind_password": "present"}
    (tmp_path / "ad" / "bind_password").chmod(0o644)
    assert p2_auth.settings_json(s, tmp_path, expiry=lambda _: None) == {
        "enabled": True, "host": "dc1.corp.example", "certificate_expires_at": None, "bind_password": "bad_mode"}
    assert SVC_PW not in repr(page) and SVC_DN not in repr(page)


def test_settings_page_when_ad_is_not_configured(tmp_path):  # D7-R11
    from cc_engine.api import p2_auth

    def never(_):
        raise AssertionError("no connection is made when AD is not configured")

    assert p2_auth.settings_json(None, tmp_path, expiry=never) == {
        "enabled": False, "host": None, "certificate_expires_at": None, "bind_password": "missing"}


def test_connection_test_shape(tmp_path, directory):  # D7-R12
    from cc_engine.api import p2_auth
    from cc_engine.domain import ad

    s = make_settings(tmp_path)
    good = p2_auth.probe_json(ad.probe(s, "alice", connect=directory.connect))
    assert good == {"ok": True, "steps": [{"step": "tls", "result": "pass", "detail": ""}, {"step": "bind", "result": "pass", "detail": ""},
                                          {"step": "search", "result": "pass", "detail": ""}]}
    bad = p2_auth.probe_json(ad.probe(s, "nobody", connect=directory.connect))
    assert bad["ok"] is False and bad["steps"][2] == {"step": "search", "result": "fail", "detail": "not_found"}
    assert SVC_PW not in repr(good) + repr(bad)


# ================================================================ review fixes (docs/dev/tickets/p2/FIX-E4.md, P2-RE4)
ALICE_DN = f"cn=Alice Liddell,ou=people,{BASE}"


def _alice_response() -> list[dict]:
    return [{"type": "searchResEntry", "dn": ALICE_DN, "raw_attributes": person("alice", ALICE_GUID, given="Alice", sn="Liddell")}]


# ---------------------------------------------------------------- RE4-5: a search the server cut short is not "exactly one"
@pytest.mark.parametrize("code", [3, 4, 11])     # timeLimitExceeded, sizeLimitExceeded, adminLimitExceeded
def test_adapter_reports_a_truncated_search(code, settings, recorded):  # RE4-5 / D7-R4
    from cc_engine.domain import ad

    d = ad.ldap_connect(settings, SVC_DN, SVC_PW)
    recorded.search_code, recorded.search_response = code, _alice_response()     # ONE entry came back before the limit hit
    with pytest.raises(ad.SearchIncomplete):
        d.search(BASE, "(sAMAccountName=alice)", ["sAMAccountName"])
    assert issubclass(ad.SearchIncomplete, ad.AdUnavailable)       # for a re-check this is "cannot confirm", never "gone"
    recorded.search_code = 0
    assert len(d.search(BASE, "(sAMAccountName=alice)", ["sAMAccountName"])) == 1


@pytest.mark.parametrize("code", [1, 10, 32, 50, 51, 52, 80])
def test_adapter_reports_other_search_failures_as_unavailable(code, settings, recorded):  # RE4-5 / D7-R6
    from cc_engine.domain import ad

    d = ad.ldap_connect(settings, SVC_DN, SVC_PW)
    recorded.search_code, recorded.search_response = code, _alice_response()
    with pytest.raises(ad.AdUnavailable) as e:
        d.search(BASE, "(sAMAccountName=alice)", ["sAMAccountName"])
    assert not isinstance(e.value, ad.SearchIncomplete)


@pytest.mark.parametrize("code", [3, 4, 11])
def test_truncated_search_refuses_the_login_without_sending_the_password(code, settings, recorded):  # RE4-5 / D7-R4
    from cc_engine.domain import ad

    recorded.search_code, recorded.search_response = code, _alice_response()
    assert ad.authenticate(settings, "alice", ALICE_PW) is None            # the same refusal as "unknown" or "wrong password"
    assert [c.kw["user"] for c in recorded.made] == [SVC_DN]               # no bind as the one entry that happened to arrive
    recorded.search_code = 0
    assert ad.authenticate(settings, "alice", ALICE_PW) is not None        # the complete answer with that one entry is accepted


def test_truncated_search_fails_the_connection_test(settings, directory):  # RE4-5 / D7-R12
    from cc_engine.domain import ad

    directory.truncated = True
    steps = ad.probe(settings, "alice", connect=directory.connect)
    assert [(x["step"], x["result"], x["detail"]) for x in steps] == [("tls", "pass", ""), ("bind", "pass", ""), ("search", "fail", "incomplete")]
    assert directory.open == 0


def test_truncated_search_is_cannot_confirm_for_a_lookup(settings, directory):  # RE4-5 / D7-R9
    from cc_engine.domain import ad

    directory.truncated = True
    with pytest.raises(ad.AdUnavailable):          # not None: None means "gone or disabled" and ends the user's sessions
        ad.lookup(settings, str(ALICE_GUID), connect=directory.connect)
    assert ad.authenticate(settings, "alice", ALICE_PW, connect=directory.connect) is None
    assert directory.binds == [SVC_DN, SVC_DN] and directory.open == 0


# ---------------------------------------------------------------- RE4-6: one deadline for a whole login
class Clock:
    def __init__(self) -> None:
        self.t = 5000.0

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> None:
        self.t += seconds


@pytest.fixture
def clock(monkeypatch) -> Clock:
    from cc_engine.domain import ad

    c = Clock()
    monkeypatch.setattr(ad, "_now", c)     # the module's monotonic clock
    return c


def test_stages_that_each_stay_under_the_timeout_still_share_it(settings, directory, clock):  # RE4-6 / D7-R5 (D7-003)
    from cc_engine.domain import ad

    directory.on_connect = lambda bind_dn: clock.advance(6)      # query bind: 6 s
    directory.on_search = lambda: clock.advance(6)               # search: 6 s more, each under 10 s on its own
    with pytest.raises(ad.AdUnavailable) as e:
        ad.authenticate(settings, "alice", ALICE_PW, connect=directory.connect)
    assert e.value.reason == "timeout"
    assert directory.binds == [SVC_DN] and directory.open == 0   # the user bind was not started after the budget ran out


def test_a_login_inside_the_budget_succeeds(settings, directory, clock):  # RE4-6
    from cc_engine.domain import ad

    directory.on_connect = lambda bind_dn: clock.advance(3)
    directory.on_search = lambda: clock.advance(3)
    assert ad.authenticate(settings, "alice", ALICE_PW, connect=directory.connect) is not None     # 3 + 3 + 3 s


def test_budget_is_spent_before_the_search(settings, directory, clock):  # RE4-6
    from cc_engine.domain import ad

    directory.on_connect = lambda bind_dn: clock.advance(10)
    with pytest.raises(ad.AdUnavailable) as e:
        ad.authenticate(settings, "alice", ALICE_PW, connect=directory.connect)
    assert e.value.reason == "timeout" and directory.filters == [] and directory.open == 0


def test_configured_timeout_is_capped_for_the_whole_login(tmp_path, directory, clock):  # RE4-6 (上限 10 秒)
    from cc_engine.domain import ad

    s = make_settings(tmp_path, timeout_s=60)                    # built by hand, past settings_from_env's own cap
    directory.on_connect = lambda bind_dn: clock.advance(10.5)
    with pytest.raises(ad.AdUnavailable) as e:
        ad.authenticate(s, "alice", ALICE_PW, connect=directory.connect)
    assert e.value.reason == "timeout"
    short = make_settings(tmp_path, timeout_s=3)
    directory.on_connect = lambda bind_dn: clock.advance(2)
    with pytest.raises(ad.AdUnavailable):                        # 2 + 2 > 3
        ad.authenticate(short, "alice", ALICE_PW, connect=directory.connect)


def test_default_factory_gives_each_stage_only_what_is_left(settings, recorded, clock):  # RE4-6 / D7-R5
    from cc_engine.domain import ad

    recorded.search_response = _alice_response()
    opened = []

    def slow_first_open() -> None:
        opened.append(1)
        if len(opened) == 1:
            clock.advance(6)                                     # resolving + connecting + handshake of the query connection

    recorded.on_open = staticmethod(slow_first_open)
    recorded.on_search = staticmethod(lambda: clock.advance(1))
    assert ad.authenticate(settings, "alice", ALICE_PW) is not None
    query, user = recorded.made
    assert (query.server.connect_timeout, query.kw["receive_timeout"]) == (10, 10)
    assert query.calls[-2][3]["time_limit"] == 4                 # 10 - 6
    assert query.socket.timeouts == [4.0, 4.0]                   # bind, then search: reads end at the shared deadline
    assert (user.server.connect_timeout, user.kw["receive_timeout"]) == (3, 3)     # 10 - 6 - 1
    assert user.socket.timeouts == [3.0]
    assert all(isinstance(c.kw["receive_timeout"], int) for c in recorded.made)    # ldap3 packs it as an integer


def test_no_connection_is_opened_after_the_deadline(settings, recorded, clock):  # RE4-6
    from dataclasses import replace

    from cc_engine.domain import ad

    with pytest.raises(ad.AdUnavailable) as e:
        ad.ldap_connect(replace(settings, deadline=clock() - 0.1), SVC_DN, SVC_PW)
    assert e.value.reason == "timeout" and recorded.made == []


def test_a_stage_that_never_returns_is_given_up_at_the_deadline(tmp_path, directory):  # RE4-6 (含解析、連線、握手)
    """Name resolution has no timeout of its own in the standard library: the caller stops waiting at the deadline anyway."""
    import threading
    import time

    from cc_engine.domain import ad

    release = threading.Event()
    directory.on_connect = lambda bind_dn: release.wait(30)
    s = make_settings(tmp_path, timeout_s=0.3)
    started = time.monotonic()
    try:
        with pytest.raises(ad.AdUnavailable) as e:
            ad.authenticate(s, "alice", ALICE_PW, connect=directory.connect)
        waited = time.monotonic() - started
        with pytest.raises(ad.AdUnavailable):
            ad.lookup(s, str(ALICE_GUID), connect=directory.connect)
        steps = ad.probe(s, "alice", connect=directory.connect)
    finally:
        release.set()
    assert e.value.reason == "timeout" and 0.25 <= waited < 5
    assert [(x["step"], x["result"], x["detail"]) for x in steps] == [("tls", "fail", "timeout"), ("bind", "skipped", ""), ("search", "skipped", "")]


def test_connection_test_shares_one_deadline(settings, directory, clock):  # RE4-6 / D7-R12
    from cc_engine.domain import ad

    directory.on_connect = lambda bind_dn: clock.advance(6)      # TLS 6 s, query bind 6 s
    steps = ad.probe(settings, "alice", connect=directory.connect)
    assert [(x["step"], x["result"], x["detail"]) for x in steps] == [("tls", "pass", ""), ("bind", "pass", ""), ("search", "fail", "timeout")]
    assert directory.open == 0


def test_lookup_shares_one_deadline(settings, directory, clock):  # RE4-6 / D7-R9
    from cc_engine.domain import ad

    directory.on_connect = lambda bind_dn: clock.advance(11)
    with pytest.raises(ad.AdUnavailable) as e:
        ad.lookup(settings, str(ALICE_GUID), connect=directory.connect)
    assert e.value.reason == "timeout" and directory.filters == []


# ---------------------------------------------------------------- RE4-13: one reading of the password file for state and use
def _unreadable(monkeypatch, f: Path) -> None:
    real = os.open

    def refuse(path, *a, **k):
        if Path(path) == f:
            raise PermissionError(13, "Permission denied")
        return real(path, *a, **k)

    monkeypatch.setattr(os, "open", refuse)


@pytest.mark.parametrize(("arrange", "state"), [
    (lambda f: f.write_text(""), "missing"),                     # an empty file is no password
    (lambda f: f.write_text("\n"), "missing"),
    (lambda f: f.write_bytes(b"\r\n"), "missing"),
    (lambda f: f.unlink(), "missing"),
    (lambda f: f.chmod(0o644), "bad_mode"),
    (lambda f: (f.unlink(), f.mkdir()), "bad_mode"),
    (lambda f: f.write_bytes(b"\xff\xfe not text\n"), "missing"),
], ids=["empty", "newline-only", "crlf-only", "absent", "world-readable", "directory", "not-utf8"])
def test_password_file_state_is_what_the_bind_uses(arrange, state, tmp_path, directory):  # RE4-13 / D7-R11
    from cc_engine.domain import ad

    s = make_settings(tmp_path)
    arrange(tmp_path / "ad" / "bind_password")
    assert ad.bind_password_state(tmp_path) == state
    with pytest.raises(ad.AdUnavailable) as e:
        ad.authenticate(s, "alice", ALICE_PW, connect=directory.connect)
    assert e.value.reason == f"bind_password_{state}" and directory.binds == []
    steps = ad.probe(s, "alice", connect=directory.connect)
    assert (steps[1]["result"], steps[1]["detail"]) == ("fail", f"bind_password_{state}")


def test_password_file_the_engine_may_not_read(tmp_path, directory, monkeypatch):  # RE4-13
    from cc_engine.domain import ad

    s = make_settings(tmp_path)
    _unreadable(monkeypatch, tmp_path / "ad" / "bind_password")
    assert ad.bind_password_state(tmp_path) == "bad_mode"
    with pytest.raises(ad.AdUnavailable) as e:
        ad.authenticate(s, "alice", ALICE_PW, connect=directory.connect)
    assert e.value.reason == "bind_password_bad_mode"


@pytest.mark.parametrize(("content", "password"), [
    (b"  two  spaces around  \n", "  two  spaces around  "),
    (b"\ttabbed\t\r\n", "\ttabbed\t"),
    (b"no-newline", "no-newline"),
    (b" \n", " "),
])
def test_only_the_line_ending_is_removed_from_the_password(content, password, tmp_path, directory):  # RE4-13
    from cc_engine.domain import ad

    s = make_settings(tmp_path)
    (tmp_path / "ad" / "bind_password").write_bytes(content)
    directory.passwords[SVC_DN] = password
    assert ad.bind_password_state(tmp_path) == "present"
    assert ad.authenticate(s, "alice", ALICE_PW, connect=directory.connect) is not None
    assert directory.bind_passwords[0] == password


def test_password_file_swapped_for_a_link_is_never_followed(tmp_path, directory):  # RE4-13
    from cc_engine.domain import ad

    s = make_settings(tmp_path)
    f = tmp_path / "ad" / "bind_password"
    real = tmp_path / "elsewhere"
    f.rename(real)
    f.symlink_to(real)
    with pytest.raises(ad.AdUnavailable) as e:
        ad.authenticate(s, "alice", ALICE_PW, connect=directory.connect)
    assert e.value.reason == "bind_password_bad_mode" and directory.binds == []


# ---------------------------------------------------------------- display name (integrator's note on report §8.9)
def test_display_name_attribute_wins_over_given_name_and_surname(settings, directory):  # FIX-E4 整合者補充
    from cc_engine.domain import ad

    directory.entries[ALICE_DN]["displayName"] = ["Liddell, Alice (研發)".encode()]
    assert ad.authenticate(settings, "alice", ALICE_PW, connect=directory.connect).display_name == "Liddell, Alice (研發)"
    directory.entries[ALICE_DN]["displayName"] = [b"  "]
    assert ad.authenticate(settings, "alice", ALICE_PW, connect=directory.connect).display_name == "Alice Liddell"
    del directory.entries[ALICE_DN]["displayName"]
    assert ad.lookup(settings, str(ALICE_GUID), connect=directory.connect).display_name == "Alice Liddell"


# ---------------------------------------------------------------- RE4-2: the overlay builds from where compose resolves its paths
def test_overlay_build_paths_exist_from_the_first_compose_file():  # RE4-2 / D7-R13
    """docker compose resolves relative paths of EVERY -f file against the directory of the FIRST one. The stack helper
    passes deploy/s1/compose.yml first, so the overlay's build context is relative to deploy/s1, not to deploy/s1/ldap."""
    import re

    root = Path(__file__).resolve().parents[3]
    script, lib = (root / "scripts" / "ldap-up.sh").read_text(), (root / "scripts" / "lib.sh").read_text()
    assert 'COMPOSE_FILE="$CC_ROOT/deploy/$_deploy/compose.yml"' in lib and "export CC_STAGE=S1" in script
    # the script composes through the stack helper (scripts/lib.sh dc), which lists every overlay of the stack
    assert 'ldc() { CC_LDAP_OVERLAY=1 dc "$@"; }' in script
    helper = lib[lib.index("dc() {"):]
    first, overlay = helper.index('args=(-f "$COMPOSE_FILE"'), helper.index('-f "$CC_ROOT/deploy/s1/ldap/compose.yml"')
    assert first < overlay                                         # the S1 compose is the first file, the overlay comes after it
    project_dir = root / "deploy" / "s1"
    assert (project_dir / "compose.yml").is_file()
    text = (project_dir / "ldap" / "compose.yml").read_text()
    build = re.search(r"^  ldap:\n    build:\n      context: (\S+)\n      dockerfile: (\S+)\n", text, re.MULTILINE)
    assert build is not None
    context = project_dir / build.group(1)
    dockerfile = context / build.group(2)                          # `dockerfile` is relative to the context
    assert context.is_dir() and dockerfile.is_file()
    assert context.resolve() == (project_dir / "ldap").resolve()
    copied = [src for line in dockerfile.read_text().splitlines() if line.startswith("COPY ")
              for src in [w for w in line.split()[1:] if not w.startswith("--")][:-1]]
    assert sorted(copied) == ["ad.schema", "ctl.sh", "entrypoint.sh", "slapd.conf.tmpl", "users.ldif"]
    for src in copied:
        assert (context / src).is_file(), src
    assert not re.search(r"^\s+- \.{1,2}/", text, re.MULTILINE)   # no other relative path (volumes come from absolute variables)


def test_e4b_6_settings_cached_until_environment_changes(caplog):  # FIX-E4B #6
    from cc_engine.domain import ad

    env = {"CC_AD_HOST": "cache.example", "CC_AD_BIND_DN": SVC_DN}
    assert ad.settings_from_env(env) is None
    assert ad.settings_from_env(dict(env, OTHER="changed")) is None
    assert len(caplog.records) == 1 and "CC_AD_BASE_DN" in caplog.text
    env["CC_AD_BASE_DN"] = BASE
    current = ad.settings_from_env(env)
    assert current is not None and ad.settings_from_env(dict(env)) is current
    env["CC_AD_RECHECK_S"] = "12"
    assert ad.settings_from_env(env).recheck_s == 12


@pytest.mark.parametrize("fail_at", ["ldap", "engine", "none"])
def test_e4b_11_ldap_up_rollback(tmp_path, fail_at):  # FIX-E4B #11
    import subprocess

    script = Path(__file__).resolve().parents[3] / "scripts" / "ldap-up.sh"
    (tmp_path / "ldap-up.sh").write_bytes(script.read_bytes())
    (tmp_path / "lib.sh").write_text("""
guard_not_production() { :; }
load_env() { :; }
STATE_DIR=$PWD CC_ROOT=$PWD CC_STACK_NAME=ccs1 CC_SECRETS_HOST_DIR=$PWD/secrets
dc() {
    echo "${CC_LDAP_OVERLAY:-0} $1 ${!#}" >> calls
    if [[ $1 == up && ${!#} == "$FAIL_AT" && ${CC_LDAP_OVERLAY:-0} == 1 ]]; then
        echo private-marker >&2
        return 42
    fi
}
""")
    ca = tmp_path / "deploy/s1/ldap/make-ca.sh"
    ca.parent.mkdir(parents=True)
    ca.write_text('mkdir -p "$1"; touch "$1/ca.crt"')
    (tmp_path / "ldap.env").write_text("CC_LDAP_PORT=47636\n")
    (tmp_path / "ldap.on").touch()
    result = subprocess.run(["bash", "ldap-up.sh", "up"], cwd=tmp_path, env={"PATH": os.environ["PATH"], "FAIL_AT": fail_at},
                            capture_output=True, text=True, check=False)
    calls = (tmp_path / "calls").read_text().splitlines()
    if fail_at == "none":
        assert result.returncode == 0 and (tmp_path / "ldap.on").exists()
        assert calls == ["1 build ldap", "1 up ldap", "1 up engine"]
    else:
        assert result.returncode != 0 and not (tmp_path / "ldap.on").exists()
        assert calls[-2:] == ["1 rm ldap", "0 up engine"]
        assert "scripts/ldap-up.sh" in result.stderr
        assert "private-marker" not in result.stdout + result.stderr


def test_e4b_11_preparation_failure_stays_off(tmp_path):  # FIX-E4B #11
    import subprocess

    script = Path(__file__).resolve().parents[3] / "scripts" / "ldap-up.sh"
    (tmp_path / "ldap-up.sh").write_bytes(script.read_bytes())
    (tmp_path / "lib.sh").write_text("""
guard_not_production() { :; }
load_env() { :; }
STATE_DIR=$PWD CC_ROOT=$PWD CC_STACK_NAME=ccs1 CC_SECRETS_HOST_DIR=$PWD/secrets
openssl() { return 1; }
dc() { touch called; }
""")
    result = subprocess.run(["bash", "ldap-up.sh", "up"], cwd=tmp_path, capture_output=True, text=True, check=False)
    assert result.returncode != 0 and "scripts/ldap-up.sh" in result.stderr
    assert not any((tmp_path / name).exists() for name in ("ldap.on", "ldap.env", "called"))
