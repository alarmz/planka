"""Independent Command Center login (SPEC §2): scrypt password hashes, opaque session tokens stored only as sha256."""
from __future__ import annotations

import hashlib
import hmac
import secrets
import threading
import time
from collections import deque
from typing import Any

from cc_engine.db.conn import Conn

_N, _R, _P = 2**14, 8, 1


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode(), salt=salt, n=_N, r=_R, p=_P, dklen=32)
    return f"scrypt${_N}${_R}${_P}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _, n, r, p, salt, dk = stored.split("$")
        got = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=int(n), r=int(r), p=int(p), dklen=len(bytes.fromhex(dk)))
    except ValueError:
        return False
    return hmac.compare_digest(got.hex(), dk)


_DUMMY = hash_password(secrets.token_hex(8))  # equalizes timing for unknown usernames


def login(conn: Conn, username: str, password: str, ttl_s: int) -> str | None:
    u = conn.execute("select id, password_hash, disabled, auth_source from engine.users where username = %s", [username]).fetchone()
    if u and (u["auth_source"] != "local" or not u["password_hash"]):
        return None
    ok = verify_password(password, u["password_hash"] if u else _DUMMY)
    if not u or not ok or u["disabled"]:
        return None
    # Recheck under lock in case an administrator disabled or reset the account during scrypt.
    current = conn.execute(
        "select id, password_hash, disabled, auth_source from engine.users where id=%s and username=%s for update",
        [u["id"], username],
    ).fetchone()
    if current != u:
        return None
    conn.execute("update engine.users set last_login_at=now() where id=%s", [u["id"]])
    token = secrets.token_urlsafe(32)
    conn.execute("insert into engine.sessions (token_hash, user_id, expires_at) values (%s, %s, now() + make_interval(secs => %s))",
                 [hashlib.sha256(token.encode()).hexdigest(), u["id"], ttl_s])
    return token


def session_user(conn: Conn, token: str | None) -> dict[str, Any] | None:
    if not token:
        return None
    return conn.execute("""select u.id, u.username, u.auth_source, u.display_name, u.must_change_password, u.version
                           from engine.sessions s join engine.users u on u.id = s.user_id
                           where s.token_hash = %s and s.expires_at > now() and not u.disabled""",
                        [hashlib.sha256(token.encode()).hexdigest()]).fetchone()


def runner_agent(conn: Conn, bearer: str | None, wind_down: bool = False) -> dict[str, Any] | None:
    """Runner identity. A disabled or quarantined identity may not take new work, but it must still reach the fenced
    wind-down endpoints of its own attempts (heartbeat/events/finish/recovery-report): that is how a cut-off worker learns
    its lease is gone and confirms its processes stopped (ADR-0011 §6). Those calls change nothing the fence refuses."""
    if not bearer:
        return None
    isolated = "" if wind_down else " and state not in ('disabled', 'quarantined')"
    return conn.execute("select * from engine.agents where token_hash = %s" + isolated,  # noqa: S608 - constant fragment
                        [hashlib.sha256(bearer.encode()).hexdigest()]).fetchone()


class RateLimiter:
    """Login throttle per username (in-process; S1 runs one API process)."""

    def __init__(self, limit: int, window_s: float) -> None:
        self.limit, self.window, self._hits, self._lock = limit, window_s, dict[str, deque[float]](), threading.Lock()

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            q = self._hits.setdefault(key, deque())
            while q and now - q[0] > self.window:
                q.popleft()
            if len(q) >= self.limit:
                return False
            q.append(now)
            return True
