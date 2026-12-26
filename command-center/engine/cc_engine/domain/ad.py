"""Company AD over LDAPS (ADR-0023 §2.1, §2.4): find one account with the query account, then bind as that account.

Rules this module keeps:
- LDAPS only. The server certificate and its host name are always verified; there is no setting or argument that turns
  either off, and a referral is never followed.
- An empty password never reaches the directory (AD treats an empty-password bind as an anonymous success).
- The account name goes into the filter only after RFC 4515 escaping.
- Passwords exist only as arguments on their way to a bind: never stored, logged, returned or quoted in an exception.
- Every "not this user" outcome of `authenticate` is the same `None`; only an unusable directory is an exception.
- One operation (a login, a re-check, a connection test) has ONE deadline on the monotonic clock, at most 10 seconds away,
  shared by everything it does: resolving the name, connecting, the TLS handshake, both binds and the search.
- Only a search the server completed counts. An answer cut short by a size, time or administrative limit is never taken
  as "exactly one account" and never as "no such account".
"""
from __future__ import annotations

import logging
import math
import os
import re
import socket
import ssl
import stat
import threading
import time
import uuid
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from functools import lru_cache
from pathlib import Path
from typing import Any, Protocol

import ldap3  # type: ignore[import-untyped]  # no stubs in the pinned toolchain
from ldap3.core.exceptions import LDAPException  # type: ignore[import-untyped]

log = logging.getLogger("cc_engine.ad")

DEFAULT_USER_FILTER = "(&(objectCategory=person)(objectClass=user)(!(userAccountControl:1.2.840.113556.1.4.803:=2)))"
MAX_TIMEOUT_S = 10
ACCOUNT_DISABLED = 0x2          # userAccountControl bit
_INVALID_CREDENTIALS = 49       # LDAP result code
_SUCCESS = 0                    # the only result code of a complete search
_TRUNCATED = (3, 4, 11)         # timeLimitExceeded, sizeLimitExceeded, adminLimitExceeded: entries may be missing
_PASSWORD_FILE_MAX = 4096
_now = time.monotonic           # the clock of every deadline in this module
_HOST = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?")
_ATTR = re.compile(r"[A-Za-z][A-Za-z0-9-]{0,63}")
_ESCAPES = {"\\": "\\5c", "*": "\\2a", "(": "\\28", ")": "\\29", "\x00": "\\00"}

Entry = tuple[str, dict[str, list[bytes]]]


class AdUnavailable(Exception):  # noqa: N818 - name fixed by docs/dev/P2-CONTRACT.md §3.3
    """The directory cannot be used right now (network, TLS, query account, configuration). `reason` is a fixed word; the
    message never contains a password or the library's own error text."""

    def __init__(self, reason: str) -> None:
        super().__init__(f"AD is unavailable ({reason})")
        self.reason = reason


class SearchIncomplete(AdUnavailable):  # noqa: N818 - named after what happened
    """The server stopped the search at a size, time or administrative limit: what came back is not the whole answer."""

    def __init__(self) -> None:
        super().__init__("search_incomplete")


class BindRejected(Exception):  # noqa: N818 - an outcome, not an error of ours
    """The directory refused these credentials."""

    def __init__(self) -> None:
        super().__init__("bind rejected")


@dataclass(frozen=True)
class AdSettings:
    host: str
    base_dn: str
    bind_dn: str
    port: int = 636
    user_filter: str = DEFAULT_USER_FILTER
    attr_login: str = "sAMAccountName"
    attr_given_name: str = "givenName"
    attr_surname: str = "sn"
    attr_mail: str = "mail"
    timeout_s: int = MAX_TIMEOUT_S
    auto_create: bool = True
    ca_file: str | None = None          # the CA that signed the domain controller's certificate; None = system trust store
    recheck_s: int = 900
    secrets_dir: Path = Path("/run/cc/secrets")
    # Not configuration: the monotonic-clock time at which the operation in progress must be over. `_bounded` sets it on
    # the copy of the settings it hands to one operation, which is how every stage (and the connection factory) sees it.
    deadline: float | None = None


@dataclass(frozen=True)
class AdIdentity:
    external_id: str                    # objectGUID: stays the same when the account is renamed
    username: str                       # the directory's login name, lower case
    display_name: str | None
    email: str | None


class Directory(Protocol):
    def search(self, base_dn: str, ldap_filter: str, attributes: Sequence[str]) -> list[Entry]: ...
    def close(self) -> None: ...


# connect(settings, bind_dn, password) -> an open, verified LDAPS connection bound as bind_dn (not bound when bind_dn is None).
# Raises BindRejected when the directory refuses the credentials and AdUnavailable for everything else.
Connect = Callable[[AdSettings, str | None, str | None], Directory]


# ---------------------------------------------------------------- settings
def _timeout(raw: str | None) -> int:
    try:
        value = int(raw) if raw else MAX_TIMEOUT_S
    except ValueError:
        return MAX_TIMEOUT_S
    return value if 1 <= value <= MAX_TIMEOUT_S else MAX_TIMEOUT_S


def _one_filter(value: str) -> bool:
    """True when the text is a single parenthesised filter (so that AND-ing a second term onto it cannot change its meaning)."""
    depth = 0
    for i, ch in enumerate(value):
        depth += (ch == "(") - (ch == ")")
        if depth < 0 or (depth == 0 and i != len(value) - 1):
            return False
    return depth == 0 and value.startswith("(")


_SETTING_KEYS = (
    "CC_AD_HOST", "CC_AD_BASE_DN", "CC_AD_BIND_DN", "CC_AD_USER_FILTER", "CC_AD_PORT", "CC_AD_RECHECK_S",
    "CC_AD_ATTR_LOGIN", "CC_AD_ATTR_GIVEN_NAME", "CC_AD_ATTR_SURNAME", "CC_AD_ATTR_MAIL", "CC_AD_TIMEOUT_S",
    "CC_AD_AUTO_CREATE", "CC_AD_CA_FILE", "CC_SECRETS_DIR",
)
_settings_lock = threading.Lock()


def settings_from_env(env: Mapping[str, str] = os.environ) -> AdSettings | None:
    """AD settings from CC_AD_*; None when AD is not configured. A configuration that is incomplete or malformed is also None
    (local accounts keep working) and is logged by variable name only."""
    snapshot = tuple((key, env[key]) for key in _SETTING_KEYS if key in env)
    with _settings_lock:  # concurrent cache misses must also log only once
        return _parse_settings(snapshot)


@lru_cache(maxsize=1)
def _parse_settings(snapshot: tuple[tuple[str, str], ...]) -> AdSettings | None:
    env = dict(snapshot)
    host = env.get("CC_AD_HOST", "").strip()
    if not host:
        return None
    base_dn, bind_dn = env.get("CC_AD_BASE_DN", "").strip(), env.get("CC_AD_BIND_DN", "").strip()
    user_filter = env.get("CC_AD_USER_FILTER", "").strip() or DEFAULT_USER_FILTER
    attrs = {key: env.get(f"CC_AD_ATTR_{key}", "").strip() or default for key, default in
             (("LOGIN", "sAMAccountName"), ("GIVEN_NAME", "givenName"), ("SURNAME", "sn"), ("MAIL", "mail"))}
    try:
        port, recheck_s = int(env.get("CC_AD_PORT") or 636), int(env.get("CC_AD_RECHECK_S") or 900)
    except ValueError:
        port = recheck_s = -1
    wrong = [name for name, ok in (
        ("CC_AD_HOST", _HOST.fullmatch(host) is not None), ("CC_AD_BASE_DN", bool(base_dn)), ("CC_AD_BIND_DN", bool(bind_dn)),
        ("CC_AD_USER_FILTER", _one_filter(user_filter)), ("CC_AD_ATTR_*", all(_ATTR.fullmatch(a) for a in attrs.values())),
        ("CC_AD_PORT/CC_AD_RECHECK_S", 1 <= port <= 65535 and recheck_s >= 1)) if not ok]
    if wrong:
        log.warning("AD login is off: invalid or missing %s", ", ".join(wrong))
        return None
    return AdSettings(host=host, port=port, base_dn=base_dn, bind_dn=bind_dn, user_filter=user_filter, attr_login=attrs["LOGIN"],
                      attr_given_name=attrs["GIVEN_NAME"], attr_surname=attrs["SURNAME"], attr_mail=attrs["MAIL"],
                      timeout_s=_timeout(env.get("CC_AD_TIMEOUT_S")), auto_create=env.get("CC_AD_AUTO_CREATE", "1") != "0",
                      ca_file=env.get("CC_AD_CA_FILE") or None, recheck_s=recheck_s,
                      secrets_dir=Path(env.get("CC_SECRETS_DIR") or "/run/cc/secrets"))


def _password_file(root: Path) -> Path:
    return Path(root) / "ad" / "bind_password"


def _read_bind_password(root: Path) -> tuple[str, str]:
    """(state, password) from ONE look at the file, so the settings page can never report something else than the bind
    uses. State is `present`, `missing` (no file, empty, or not text) or `bad_mode` (not a regular file, a symbolic link,
    readable by others, or not readable by the Engine) - the same words as the GitLab secrets. Only the line ending is
    removed from the content: spaces at either end belong to the password."""
    try:
        fd = os.open(_password_file(root), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        return "missing", ""
    except OSError:                     # a symbolic link (ELOOP), no permission, ...
        return "bad_mode", ""
    try:
        st = os.fstat(fd)               # the file that was opened, not whatever the name points to a moment later
        if not stat.S_ISREG(st.st_mode) or st.st_mode & stat.S_IRWXO:
            return "bad_mode", ""
        raw = os.read(fd, _PASSWORD_FILE_MAX)
    except OSError:
        return "bad_mode", ""
    finally:
        os.close(fd)
    try:
        value = raw.decode("utf-8").rstrip("\r\n")
    except UnicodeDecodeError:
        return "missing", ""
    return ("present", value) if value else ("missing", "")


def bind_password_state(root: Path) -> str:
    """`present`, `missing` or `bad_mode`; see `_read_bind_password`."""
    return _read_bind_password(root)[0]


def _bind_password(settings: AdSettings) -> str:
    state, value = _read_bind_password(settings.secrets_dir)
    if state != "present":
        raise AdUnavailable(f"bind_password_{state}")
    return value


# ---------------------------------------------------------------- one deadline per operation
def _remaining(settings: AdSettings) -> float:
    """Seconds left before the deadline of the operation in progress; AdUnavailable("timeout") once it has passed."""
    if settings.deadline is None:       # a stage used on its own
        return float(min(settings.timeout_s, MAX_TIMEOUT_S))
    left = settings.deadline - _now()
    if left <= 0:
        raise AdUnavailable("timeout")
    return left


def _bounded[T](settings: AdSettings, work: Callable[[AdSettings], T]) -> T:
    """Run one whole operation under one deadline. Every stage gets only what is left of it (`_remaining`), and the caller
    stops waiting at the deadline even when a stage cannot be interrupted: resolving a host name has no timeout of its own.
    The abandoned worker ends by itself at its next stage or socket timeout; its result is dropped."""
    budget = min(settings.timeout_s, MAX_TIMEOUT_S)
    timed = replace(settings, deadline=_now() + budget)
    outcome: list[tuple[T | None, BaseException | None]] = []

    def run() -> None:
        try:
            outcome.append((work(timed), None))
        except BaseException as e:  # noqa: BLE001 - handed to the waiting caller below
            outcome.append((None, e))

    worker = threading.Thread(target=run, name="cc-ad", daemon=True)
    worker.start()
    worker.join(budget)
    if not outcome:
        raise AdUnavailable("timeout")
    value, error = outcome[0]
    if error is not None:
        raise error
    return value  # type: ignore[return-value]  # set whenever error is None


# ---------------------------------------------------------------- names and filters
def normalize(username: str) -> str:
    """`alice`, `alice@corp.example` and `CORP\\alice` are the same login name (sAMAccountName, lower case)."""
    name = username.strip()
    if "\\" in name:
        name = name.rsplit("\\", 1)[1]
    return name.split("@", 1)[0].strip().lower()


def escape_filter(value: str) -> str:
    """RFC 4515 escaping of an assertion value."""
    return "".join(_ESCAPES.get(ch, ch) for ch in value)


# ---------------------------------------------------------------- LDAPS
def ssl_context(settings: AdSettings) -> ssl.SSLContext:
    """Certificate and host name are verified, TLS 1.2 or newer. With `ca_file` that CA is the only trust root."""
    ctx = ssl.create_default_context(ssl.Purpose.SERVER_AUTH, cafile=settings.ca_file)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.check_hostname = True
    ctx.verify_mode = ssl.CERT_REQUIRED
    return ctx


class _VerifiedTls(ldap3.Tls):  # type: ignore[misc]
    """ldap3 builds its own context with check_hostname off and matches names itself; here the standard library does the
    whole handshake check (chain, validity dates, host name) before any LDAP message is sent."""

    def __init__(self, context: ssl.SSLContext, settings: AdSettings) -> None:
        super().__init__(validate=ssl.CERT_REQUIRED)
        self._context, self._settings = context, settings

    def wrap_socket(self, connection: Any, do_handshake: bool = False) -> None:
        connection.socket.settimeout(_remaining(self._settings))     # the handshake ends at the operation's deadline
        connection.socket = self._context.wrap_socket(connection.socket, server_side=False, do_handshake_on_connect=True,
                                                      server_hostname=connection.server.host)


def _whole_seconds(settings: AdSettings) -> int:
    """What is left of the deadline for the library settings that take whole seconds: rounded up, so never zero ("no
    limit") and never more than the configured timeout. The exact value is put on the socket itself (`_limit_socket`)."""
    return max(1, math.ceil(_remaining(settings)))


def _limit_socket(conn: Any, settings: AdSettings) -> None:
    """Reads and writes of the next LDAP exchange on this connection end at the operation's deadline."""
    sock = getattr(conn, "socket", None)
    if sock is not None:
        sock.settimeout(_remaining(settings))


def ldap_server(settings: AdSettings) -> ldap3.Server:
    if _HOST.fullmatch(settings.host) is None:      # ldap3 would read a scheme out of the host ("ldap://...") and drop TLS
        raise AdUnavailable("configuration")
    server = ldap3.Server(settings.host, port=settings.port, use_ssl=True, get_info=ldap3.NONE,
                          tls=_VerifiedTls(ssl_context(settings), settings), connect_timeout=_whole_seconds(settings))
    if server.ssl is not True:
        raise AdUnavailable("configuration")
    return server


class _Ldap3Directory:
    __slots__ = ("_conn", "_settings")

    def __init__(self, conn: Any, settings: AdSettings) -> None:
        self._conn, self._settings = conn, settings

    def search(self, base_dn: str, ldap_filter: str, attributes: Sequence[str]) -> list[Entry]:
        limit = _whole_seconds(self._settings)
        try:
            _limit_socket(self._conn, self._settings)
            self._conn.search(base_dn, ldap_filter, search_scope=ldap3.SUBTREE, attributes=list(attributes), size_limit=2,
                              time_limit=limit)
            code, response = self._conn.result.get("result"), self._conn.response or []
        except AdUnavailable:
            raise
        except (LDAPException, OSError):
            raise AdUnavailable("search") from None
        if code in _TRUNCATED:          # whatever entries did arrive are not the whole answer
            raise SearchIncomplete()
        if code != _SUCCESS:
            raise AdUnavailable("search")
        return [(str(e["dn"]), {str(k): [bytes(v) for v in values] for k, values in e["raw_attributes"].items()})
                for e in response if e.get("type") == "searchResEntry"]

    def close(self) -> None:
        try:
            self._conn.unbind()
        except (LDAPException, OSError):
            pass


def ldap_connect(settings: AdSettings, bind_dn: str | None, password: str | None) -> Directory:
    """The real connection factory. `bind_dn=None` opens the verified connection without binding (the TLS step of `probe`)."""
    if bind_dn is not None and not password:
        raise BindRejected()            # a DN with an empty password would be an unauthenticated bind, which AD accepts
    try:
        conn = ldap3.Connection(ldap_server(settings), user=bind_dn, password=password if bind_dn is not None else None,
                                authentication=ldap3.SIMPLE if bind_dn is not None else ldap3.ANONYMOUS, auto_bind=ldap3.AUTO_BIND_NONE,
                                auto_referrals=False, raise_exceptions=False, read_only=True, receive_timeout=_whole_seconds(settings))
        conn.open()
        accepted = True
        if bind_dn is not None:
            _limit_socket(conn, settings)
            accepted = bool(conn.bind())
        code = None if accepted else conn.result.get("result")
    except AdUnavailable:
        raise
    except (LDAPException, OSError, ValueError):   # ssl.SSLError (untrusted certificate, wrong host name) is an OSError
        raise AdUnavailable("connect") from None
    directory = _Ldap3Directory(conn, settings)
    if not accepted:
        directory.close()
        if code == _INVALID_CREDENTIALS:
            raise BindRejected()
        raise AdUnavailable("bind")
    return directory


# ---------------------------------------------------------------- lookups
def _first(attrs: dict[str, list[bytes]], name: str) -> bytes | None:
    for key, values in attrs.items():
        if key.lower() == name.lower() and values:
            return values[0]
    return None


def _text(attrs: dict[str, list[bytes]], name: str) -> str:
    raw = _first(attrs, name)
    return raw.decode("utf-8", "replace").replace("\x00", "").strip() if raw else ""   # PostgreSQL text cannot hold NUL


def _identity(settings: AdSettings, attrs: dict[str, list[bytes]]) -> AdIdentity | None:
    """None for an entry that may not log in: disabled, or without a usable objectGUID or login name."""
    guid, login = _first(attrs, "objectGUID"), _text(attrs, settings.attr_login).lower()
    try:
        control = int(_text(attrs, "userAccountControl") or 0)
    except ValueError:
        return None
    if guid is None or len(guid) != 16 or not login or control & ACCOUNT_DISABLED:
        return None
    # the directory's own display name when it has one, otherwise "given name surname"
    name = _text(attrs, "displayName") or " ".join(p for p in (_text(attrs, settings.attr_given_name), _text(attrs, settings.attr_surname)) if p)
    return AdIdentity(external_id=str(uuid.UUID(bytes_le=guid)), username=login, display_name=name or None,
                      email=_text(attrs, settings.attr_mail) or None)


def _attributes(settings: AdSettings) -> list[str]:
    return [settings.attr_login, settings.attr_given_name, settings.attr_surname, settings.attr_mail, "displayName", "objectGUID",
            "userAccountControl"]


def _query_bind(settings: AdSettings, connect: Connect) -> Directory:
    password = _bind_password(settings)
    _remaining(settings)
    try:
        return connect(settings, settings.bind_dn, password)
    except BindRejected:
        raise AdUnavailable("bind") from None      # the query account is refused: a configuration problem, not the user's


def _search(settings: AdSettings, directory: Directory, term: str) -> list[Entry]:
    """Every entry (the adapter asks for at most two) matching the configured filter AND `term`; closes the connection."""
    try:
        _remaining(settings)
        return directory.search(settings.base_dn, f"(&{settings.user_filter}{term})", _attributes(settings))
    finally:
        directory.close()


def _find_one(settings: AdSettings, term: str, connect: Connect) -> tuple[str, AdIdentity] | None:
    """The single enabled account matching the configured filter AND `term`, found with the query account. None only on a
    complete answer (no entry, several, or one that may not log in); SearchIncomplete when the server cut the search short."""
    entries = _search(settings, _query_bind(settings, connect), term)
    if len(entries) != 1:
        return None
    identity = _identity(settings, entries[0][1])
    return (entries[0][0], identity) if identity is not None else None


def authenticate(settings: AdSettings, username: str, password: str, connect: Connect = ldap_connect) -> AdIdentity | None:
    """Search + bind, under one deadline. None when the account is unknown, ambiguous, disabled, the password is wrong or the
    search was cut short (the caller cannot tell which); AdUnavailable when the directory cannot be asked in time."""
    name = normalize(username) if isinstance(username, str) else ""
    if not password or not name:
        return None

    def work(timed: AdSettings) -> AdIdentity | None:
        try:
            found = _find_one(timed, f"({timed.attr_login}={escape_filter(name)})", connect)
        except SearchIncomplete:
            return None                 # not "exactly one": the password is not sent to whichever entry happened to arrive
        if found is None:
            return None
        dn, identity = found
        _remaining(timed)
        try:
            connect(timed, dn, password).close()
        except BindRejected:
            return None
        _remaining(timed)               # an answer that arrives after the deadline is not used (the caller has stopped waiting)
        return identity

    return _bounded(settings, work)


def lookup(settings: AdSettings, external_id: str, connect: Connect = ldap_connect) -> AdIdentity | None:
    """The account with this objectGUID as the query account sees it now. None only when a complete search says it is gone
    or disabled; AdUnavailable (SearchIncomplete included) when that cannot be confirmed."""
    try:
        guid = uuid.UUID(external_id).bytes_le
    except (ValueError, AttributeError, TypeError):
        return None
    term = "(objectGUID=" + "".join(f"\\{b:02x}" for b in guid) + ")"

    def work(timed: AdSettings) -> AdIdentity | None:
        found = _find_one(timed, term, connect)
        return found[1] if found else None

    return _bounded(settings, work)


def probe(settings: AdSettings, username: str, connect: Connect = ldap_connect) -> list[dict[str, str]]:
    """The settings page's connection test: TLS, query-account bind, search for one named account - the three under one
    deadline, like a login. Results only, no secrets."""
    steps = {"tls": ("skipped", ""), "bind": ("skipped", ""), "search": ("skipped", "")}

    def work(timed: AdSettings) -> None:
        connect(timed, None, None).close()
        steps["tls"] = ("pass", "")
        directory = _query_bind(timed, connect)
        steps["bind"] = ("pass", "")
        name = normalize(username)
        if name:
            found = len(_search(timed, directory, f"({timed.attr_login}={escape_filter(name)})"))
        else:
            directory.close()
            found = 0
        steps["search"] = ("pass", "") if found == 1 else ("fail", "not_found" if found == 0 else "ambiguous")

    try:
        _bounded(settings, work)
        report = dict(steps)
    except AdUnavailable as e:
        report = dict(steps)            # a worker given up at the deadline may still be running: report what was known then
        failed = next((step for step, (result, _) in report.items() if result == "skipped"), None)
        reason = "incomplete" if isinstance(e, SearchIncomplete) else e.reason
        if failed is not None:
            report[failed] = ("fail", "rejected" if (failed, reason) == ("bind", "bind") else reason)
    return [{"step": step, "result": result, "detail": detail} for step, (result, detail) in report.items()]


def _peer_not_after(settings: AdSettings) -> str:
    with socket.create_connection((settings.host, settings.port), timeout=settings.timeout_s) as raw, \
            ssl_context(settings).wrap_socket(raw, server_hostname=settings.host) as tls:
        return str((tls.getpeercert() or {}).get("notAfter", ""))


def certificate_expiry(settings: AdSettings, fetch: Callable[[AdSettings], str] = _peer_not_after) -> datetime | None:
    """When the domain controller's certificate expires; None when a verified connection cannot be made."""
    try:
        return datetime.fromtimestamp(ssl.cert_time_to_seconds(fetch(settings)), UTC)
    except (OSError, ValueError):
        return None
