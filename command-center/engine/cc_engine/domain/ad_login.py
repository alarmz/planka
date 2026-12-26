"""AD identities as Command Center users (ADR-0023 §2.2, §2.3, §2.6).

A person is recognised by objectGUID (`engine.users.external_id`), never by name: a rename in AD keeps the same row, and an
account re-created under an old name is a different person. A user name that belongs to a local account always stays local.
The first login creates the row with no role and no project grant. Passwords are passed straight to the bind and nowhere else.

No row lock is held while the directory or Planka is being asked (either may block for its timeout).
"""
from __future__ import annotations

import logging
import os
from collections import OrderedDict
from collections.abc import Callable
from threading import Lock
from time import monotonic
from typing import Any

import psycopg

from cc_engine import config
from cc_engine.adapters.planka.client import Planka
from cc_engine.db.conn import Conn, tx
from cc_engine.domain import ad, service, users

log = logging.getLogger("cc_engine.ad")

_COLUMNS = "id, username, auth_source, display_name, email, external_id, disabled, last_login_at"
_PLANKA_TIMEOUT_S = 3

# planka_ids(email) -> the ids of the Planka users whose e-mail address is exactly this one (letter case aside).
PlankaIds = Callable[[str], list[str]]


def planka_ids_by_email(email: str) -> list[str]:
    """The default lookup: the Engine's own Planka client as the service user. A read; Planka is never written to."""
    cfg = config.from_env()
    if not cfg.planka_url or not cfg.planka_api_key:
        return []
    items = Planka(cfg.planka_url, api_key=cfg.planka_api_key, timeout=_PLANKA_TIMEOUT_S).req("GET", "/api/users")["items"]
    wanted = email.strip().lower()
    return [str(u["id"]) for u in items if isinstance(u.get("email"), str) and u["email"].strip().lower() == wanted]


_misses: OrderedDict[tuple[str, str], float] = OrderedDict()
_misses_lock = Lock()


def _planka_match(who: ad.AdIdentity, planka_ids: PlankaIds | None) -> str | None:
    """Only a unique match can bind. Keep bounded, process-local misses, never a positive identity."""
    if not who.email:
        return None
    key = (who.external_id, who.email.strip().lower())
    try:
        retry = int(os.environ.get("CC_AD_PLANKA_RETRY_S", "3600"))
    except ValueError:
        retry = 3600
    with _misses_lock:
        last = _misses.get(key)
        if last is not None and monotonic() - last < (retry if retry > 0 else 3600):
            return None
        _misses.pop(key, None)
    try:
        found = list((planka_ids or planka_ids_by_email)(who.email))
    except Exception as e:  # noqa: BLE001 - Planka failures must not fail AD login
        log.warning("Planka user lookup for an AD login failed (%s)", type(e).__name__)
        found = []
    if len(found) == 1:
        return str(found[0])
    with _misses_lock:
        _misses[key] = monotonic()
        if len(_misses) > 4096:
            _misses.popitem(last=False)
    return None


def _bind_planka(conn: Conn, row: dict[str, Any], planka_id: str | None) -> None:
    """Bind only a user who has no Planka identity yet to a Planka identity no other account holds."""
    if planka_id is None:
        return
    done = conn.execute("""update engine.users set planka_user_id = %s where id = %s and planka_user_id is null
                           and not exists (select 1 from engine.users o where o.planka_user_id = %s)""", [planka_id, row["id"], planka_id])
    if done.rowcount == 1:
        service.audit(conn, f"user:{row['username']}", "user.link_planka", f"user:{row['id']}", "ok", None)


def _is_local_name(conn: Conn, name: str) -> bool:
    return conn.execute("select 1 from engine.users where lower(username) = %s and auth_source = 'local'", [name]).fetchone() is not None


def _locked(conn: Conn, external_id: str) -> dict[str, Any] | None:
    return conn.execute("select id, username, auth_source, disabled from engine.users where external_id = %s for update", [external_id]).fetchone()


def _refresh(conn: Conn, known: dict[str, Any], who: ad.AdIdentity) -> dict[str, Any] | None:
    """Name, display name and e-mail address as AD has them now. A new login name is taken only while no other row has it;
    otherwise the old one stays."""
    statement = f"""update engine.users set username = %s, display_name = %s, email = %s, last_login_at = now(), ad_checked_at = now()
                    where id = %s returning {_COLUMNS}"""  # noqa: S608 - constant column list
    taken = conn.execute("select 1 from engine.users where lower(username) = %s and id is distinct from %s", [who.username, known["id"]]).fetchone()
    if not taken and who.username != known["username"]:
        try:
            with conn.transaction():        # a savepoint: only this statement is undone when the name turns out to be taken
                return conn.execute(statement, [who.username, who.display_name, who.email, known["id"]]).fetchone()
        except psycopg.errors.UniqueViolation:
            pass                            # an account of that name was created after we looked: it keeps the name
    return conn.execute(statement, [known["username"], who.display_name, who.email, known["id"]]).fetchone()


def login(conn: Conn, settings: ad.AdSettings | None, username: str, password: str, connect: ad.Connect = ad.ldap_connect,
          planka_ids: PlankaIds | None = None) -> dict[str, Any] | None:
    """The engine.users row of the AD account that just proved its password, created on first login. None for every refusal;
    ad.AdUnavailable when the directory cannot be asked. The caller creates the session. `planka_ids` is the injectable
    Planka lookup of §2.6 (None = `planka_ids_by_email`)."""
    if settings is None or not password:
        return None
    name = ad.normalize(username)
    if not name or "\x00" in name:                  # a NUL cannot be an account name (and PostgreSQL text cannot hold one)
        return None
    if _is_local_name(conn, name):
        return None                                 # the name is a local account's: AD never takes it over
    who = ad.authenticate(settings, name, password, connect)
    if who is None or _is_local_name(conn, who.username):
        return None
    # Planka is asked now, before any row is locked, and only when this login can still succeed and has nothing bound yet.
    seen = conn.execute("select planka_user_id, disabled from engine.users where external_id = %s", [who.external_id]).fetchone()
    if seen is None and not settings.auto_create:
        return None
    if seen is not None and seen["disabled"]:
        return None
    planka_id = _planka_match(who, planka_ids) if seen is None or seen["planka_user_id"] is None else None

    known = _locked(conn, who.external_id)
    row: dict[str, Any] | None = None
    if known is None:
        if not settings.auto_create:
            return None
        # a taken user name (for example an AD account deleted and re-created: new objectGUID, old name) inserts nothing
        row = conn.execute(
            f"""insert into engine.users (username, auth_source, display_name, email, external_id, last_login_at, ad_checked_at)
                values (%s, 'ad', %s, %s, %s, now(), now()) on conflict do nothing returning {_COLUMNS}""",  # noqa: S608 - constant column list
            [who.username, who.display_name, who.email, who.external_id]).fetchone()
        if row is None:
            # Nothing inserted. Either the same account's other login created the row a moment ago (it is found by
            # objectGUID and treated like any known row) or the name is someone else's (nothing is found: refused).
            known = _locked(conn, who.external_id)
            if known is None:
                return None
    if known is not None:
        if known["disabled"] or known["auth_source"] != "ad":
            return None
        row = _refresh(conn, known, who)
    if row is not None:
        _bind_planka(conn, row, planka_id)
    return row


def recheck(conn: Conn, settings: ad.AdSettings | None, user: dict[str, Any], connect: ad.Connect = ad.ldap_connect) -> bool:
    """False when this user's session must end: a complete search says the AD account is gone or disabled (all the user's
    sessions are revoked here). Asks the directory at most once per `recheck_s`. While that cannot be confirmed - AD cannot
    be reached, or the search was cut short - the session keeps working until its own expiry."""
    if settings is None:
        return True
    row = conn.execute("""select auth_source, external_id, (ad_checked_at is null or ad_checked_at <= now() - make_interval(secs => %s)) as due
                          from engine.users where id = %s""", [settings.recheck_s, user["id"]]).fetchone()
    if row is None or row["auth_source"] != "ad" or not row["due"]:
        return True
    # Commit the claim before LDAP, leaving no lock across the lookup. Two readers may both have seen "due".
    with tx(os.environ["CC_ENGINE_DB_DSN"]) as claim:
        claimed = claim.execute("""update engine.users set ad_checked_at = now() where id = %s and auth_source = 'ad'
                                   and (ad_checked_at is null or ad_checked_at <= now() - make_interval(secs => %s))
                                   returning external_id""", [user["id"], settings.recheck_s]).fetchone()
    if claimed is None:
        return True
    try:
        alive = ad.lookup(settings, str(claimed["external_id"]), connect) is not None
    except ad.AdUnavailable:  # includes truncated searches
        return True
    if not alive:
        users.revoke_sessions(conn, user["id"])
    return alive
