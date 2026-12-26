"""AD identities as Command Center users (ADR-0023 §2.2, §2.3).

A person is recognised by objectGUID (`engine.users.external_id`), never by name: a rename in AD keeps the same row, and an
account re-created under an old name is a different person. A user name that belongs to a local account always stays local.
The first login creates the row with no role and no project grant. Passwords are passed straight to the bind and nowhere else.

No row lock is held while the directory is being asked (it may block for the connection timeout).
"""
from __future__ import annotations

from typing import Any

from cc_engine.db.conn import Conn
from cc_engine.domain import ad, users

_COLUMNS = "id, username, auth_source, display_name, email, external_id, disabled, last_login_at"


def login(conn: Conn, settings: ad.AdSettings | None, username: str, password: str, connect: ad.Connect = ad.ldap_connect) -> dict[str, Any] | None:
    """The engine.users row of the AD account that just proved its password, created on first login. None for every refusal;
    ad.AdUnavailable when the directory cannot be asked. The caller creates the session."""
    if settings is None or not password:
        return None
    name = ad.normalize(username)
    if not name or "\x00" in name:                  # a NUL cannot be an account name (and PostgreSQL text cannot hold one)
        return None
    if conn.execute("select 1 from engine.users where lower(username) = %s and auth_source = 'local'", [name]).fetchone():
        return None                                 # the name is a local account's: AD never takes it over
    who = ad.authenticate(settings, name, password, connect)
    if who is None:
        return None
    if conn.execute("select 1 from engine.users where lower(username) = %s and auth_source = 'local'", [who.username]).fetchone():
        return None
    known = conn.execute("select id, username, disabled from engine.users where external_id = %s for update", [who.external_id]).fetchone()
    if known is None:
        if not settings.auto_create:
            return None
        # a taken user name (for example an AD account deleted and re-created: new objectGUID, old name) inserts nothing
        created: dict[str, Any] | None = conn.execute(
            f"""insert into engine.users (username, auth_source, display_name, email, external_id, last_login_at, ad_checked_at)
                values (%s, 'ad', %s, %s, %s, now(), now()) on conflict do nothing returning {_COLUMNS}""",  # noqa: S608 - constant column list
            [who.username, who.display_name, who.email, who.external_id]).fetchone()
        return created
    if known["disabled"]:
        return None
    taken = conn.execute("select 1 from engine.users where lower(username) = %s and id is distinct from %s", [who.username, known["id"]]).fetchone()
    row: dict[str, Any] | None = conn.execute(
        f"""update engine.users set username = %s, display_name = %s, email = %s, last_login_at = now(), ad_checked_at = now()
            where id = %s returning {_COLUMNS}""",  # noqa: S608 - constant column list
        [known["username"] if taken else who.username, who.display_name, who.email, known["id"]]).fetchone()
    return row


def recheck(conn: Conn, settings: ad.AdSettings | None, user: dict[str, Any], connect: ad.Connect = ad.ldap_connect) -> bool:
    """False when this user's session must end: the AD account is gone or disabled (all the user's sessions are revoked here).
    Asks the directory at most once per `recheck_s`; while AD cannot be reached the session keeps working until its own expiry."""
    if settings is None:
        return True
    row = conn.execute("""select auth_source, external_id, (ad_checked_at is null or ad_checked_at <= now() - make_interval(secs => %s)) as due
                          from engine.users where id = %s""", [settings.recheck_s, user["id"]]).fetchone()
    if row is None or row["auth_source"] != "ad" or not row["due"]:
        return True
    try:
        alive = ad.lookup(settings, str(row["external_id"]), connect) is not None
    except ad.AdUnavailable:
        alive = True                                # an AD outage must not log everyone out; ask again after the next period
    if not alive:
        users.revoke_sessions(conn, user["id"])
        return False
    conn.execute("update engine.users set ad_checked_at = now() where id = %s", [user["id"]])
    return True
