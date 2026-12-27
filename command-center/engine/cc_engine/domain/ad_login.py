"""AD identities as Command Center users (ADR-0023 §2.2, §2.3, §2.6).

A person is recognised by objectGUID (`engine.users.external_id`), never by name: a rename in AD keeps the same row, and an
account re-created under an old name is a different person. A user name that belongs to a local account always stays local.
The first login creates the row with no role, no project grant and no Planka user. Passwords are passed straight to the bind and nowhere else.

No row lock is held while the directory is being asked (it may block for its timeout).
"""
from __future__ import annotations

import logging
import os
from typing import Any

import psycopg

from cc_engine.db.conn import Conn, tx
from cc_engine.domain import ad, users

log = logging.getLogger("cc_engine.ad")

_COLUMNS = "id, username, auth_source, display_name, email, external_id, disabled, last_login_at"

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


def login(conn: Conn, settings: ad.AdSettings | None, username: str, password: str,
          connect: ad.Connect = ad.ldap_connect) -> dict[str, Any] | None:
    """The engine.users row of the AD account that just proved its password, created on first login. None for every refusal;
    ad.AdUnavailable when the directory cannot be asked. The caller creates the session. The Planka user that acts for the
    account is never set here (§2.6): an administrator states it with `engine-admin link-planka-user`."""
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
    seen = conn.execute("select disabled from engine.users where external_id = %s", [who.external_id]).fetchone()
    if seen is None and not settings.auto_create:
        return None
    if seen is not None and seen["disabled"]:
        return None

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
