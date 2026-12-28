"""Notion transport and durable archive queue (ADR-0025)."""

import hashlib
import os
import threading
import time
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlencode
from uuid import UUID

import httpx
from cryptography.exceptions import InvalidTag

from cc_engine.config import Settings
from cc_engine.db.conn import Conn, must, tx
from cc_engine.domain import fleet, notion_docs, secretbox, service
from cc_engine.domain.errors import ApiError, conflict

Row = dict[str, Any]
BASE = "https://api.notion.com"


def endpoint() -> str:
    if os.getenv("CC_ALLOW_FAKE_NOTION") == "1" and os.getenv("CC_NOTION_API_BASE"):
        return os.environ["CC_NOTION_API_BASE"].rstrip("/")
    return BASE


def root() -> Path:
    return Path(os.getenv("CC_SECRETS_DIR", "/run/cc/secrets"))


def credential(row: Row | None) -> tuple[str, str]:
    path = root() / "notion/token"
    try:
        if path.exists():
            if path.stat().st_mode & 0o007:
                raise ValueError
            value = path.read_text().strip()
            source = "file"
        elif row:
            value = secretbox.open_box(secretbox.load(root() / "master.key"), row["ciphertext"]).decode()
            source = "database"
        else:
            return "none", ""
        if len(value) < 8 or not value.isascii() or not value.isprintable() or " " in value:
            raise ValueError
        return source, value
    except (OSError, ValueError, InvalidTag):
        raise ApiError(409, "credential_invalid", "Check Notion credential and master.key permissions") from None


class Pace:
    def __init__(self, clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep):
        self.clock, self.sleep, self.lock, self.next = clock, sleep, threading.Lock(), 0.0

    def wait(self) -> None:
        with self.lock:
            self.sleep(max(0, self.next - self.clock()))
            self.next = self.clock() + 0.334


PACE = Pace()


class Failure(Exception):
    def __init__(self, status: int, wait: int = 0):
        self.status, self.wait = status, wait
        messages = {
            400: "Notion rejected the page content or properties. Check the destination schema.",
            401: "Notion credential is invalid. Replace the credential.",
            403: "Share the destination with the Notion integration and grant edit access",
            404: "Destination unavailable. Share the destination with the Notion integration first",
        }
        super().__init__(messages.get(status, f"Notion request failed ({status})"))


class InvalidResponse(Failure):
    def __init__(self) -> None:
        super().__init__(502)


def retry(error: Failure, attempt: int) -> int | None:
    if isinstance(error, InvalidResponse) or attempt >= 8 or (error.status not in (0, 429) and not 500 <= error.status < 600):
        return None
    return error.wait or int(2 ** (attempt - 1))


class Client:
    def __init__(self, value: str, send: Callable[..., httpx.Response] = httpx.request, pace: Pace = PACE):
        self.value, self.send, self.pace = value, send, pace

    def check_identity(self) -> None:
        user = self.call("GET", "/users/me")
        if user.get("object") != "user" or not isinstance(user.get("id"), str) or not user["id"]:
            raise InvalidResponse()

    def call(self, method: str, path: str, body: Row | None = None) -> Row:
        self.pace.wait()
        try:
            response = self.send(
                method,
                endpoint() + "/v1" + path,
                json=body,
                timeout=10,
                trust_env=False,
                follow_redirects=False,
                headers={"Authorization": "Bearer " + self.value, "Notion-Version": "2022-06-28"},
            )
            if not response.is_success:
                if response.status_code == 400 and method == "PATCH" and path.startswith("/pages/"):
                    # Notion rejects edits to archived pages with validation_error.
                    detail = response.json()
                    message = str(detail.get("message", "")).lower() if isinstance(detail, dict) else ""
                    if any(term in message for term in ("is archived", "archived page", "archived block", "in trash", "in the trash")):
                        raise Failure(404)
                delay = response.headers.get("Retry-After", "") if response.status_code == 429 else ""
                raise Failure(response.status_code, int(delay) if delay.isdecimal() else 0)
            result = response.json()
            if not isinstance(result, dict):
                raise InvalidResponse()
            return result
        except httpx.TimeoutException:
            raise Failure(0) from None
        except httpx.HTTPError:
            raise Failure(-1) from None
        except ValueError:
            raise InvalidResponse() from None


def current(conn: Conn) -> Row | None:
    return conn.execute("""select s.*,u.username from engine.integration_secrets s join engine.users u on u.id=s.configured_by
                           where integration='notion'""").fetchone()


# File credentials have no database row. Retain only the rejected fingerprint in this process.
_invalid_file: bytes | None = None


def file_invalid(value: str) -> bool:
    return _invalid_file == hashlib.sha256(value.encode()).digest()


def set_file_status(value: str, invalid: bool) -> None:
    global _invalid_file
    _invalid_file = hashlib.sha256(value.encode()).digest() if invalid else None


def invalidate(conn: Conn, c: Client) -> None:
    row = current(conn)
    try:
        source, value = credential(row)
    except ApiError:
        return
    if value != c.value:
        return
    if source == "file":
        set_file_status(value, True)
    elif row:
        conn.execute("update engine.integration_secrets set invalid=true where integration='notion' and ciphertext=%s", [row["ciphertext"]])


def client(conn: Conn) -> Client:
    _, value = credential(current(conn))
    if not value:
        raise conflict("not_configured", "Configure Notion first")
    return Client(value)


def destinations(c: Client) -> list[Row]:
    try:
        return _search(c)
    except (AttributeError, KeyError, TypeError, ValueError):
        raise InvalidResponse() from None


def _search(c: Client) -> list[Row]:
    items = []
    query: Row = {}
    while True:
        result = c.call("POST", "/search", query)
        if not isinstance(result["results"], list) or not isinstance(result.get("has_more", False), bool):
            raise InvalidResponse()
        for obj in result["results"]:
            if obj["object"] not in ("page", "database"):
                raise InvalidResponse()
            if "title" in obj or obj["object"] == "database":
                title = obj["title"]
            else:
                title = next((v["title"] for v in obj["properties"].values() if v.get("type") == "title"), [])
            if not isinstance(title, list):
                raise InvalidResponse()
            name = "".join(t["plain_text"] for t in title)
            items.append({"kind": obj["object"], "id": str(UUID(obj["id"])), "title": name.replace(c.value, "[redacted]")})
        if not result.get("has_more"):
            return items
        cursor = result["next_cursor"]
        if not isinstance(cursor, str) or not cursor or cursor == query.get("start_cursor"):
            raise InvalidResponse()
        query = {"start_cursor": cursor}


def database_title(c: Client, destination: str) -> str:
    props = c.call("GET", "/databases/" + destination).get("properties")
    if not isinstance(props, dict) or not all(isinstance(v, dict) for v in props.values()):
        raise InvalidResponse()
    title = next((name for name, prop in props.items() if prop.get("type") == "title"), None)
    required = dict.fromkeys(("類型", "專案", "版本", "狀態"), "rich_text")
    required.update({"Command Center": "url", "歸檔時間": "date"})
    missing = {k: v for k, v in required.items() if props.get(k, {}).get("type") != v}
    if not title:
        missing["標題 (any name)"] = "title"
    if missing:
        fields = ", ".join(f"{k}: {v}" for k, v in missing.items())
        raise conflict("database_schema", "Missing or incorrect Notion properties: " + fields, required=missing)
    notion_docs.scan(str(title))
    return str(title)


def settings(conn: Conn, pid: str) -> Row | None:
    return conn.execute(
        """select s.*,p.name from engine.notion_settings s join engine.projects p on p.id=s.project_id
        where project_id=%s for update of s""",
        [pid],
    ).fetchone()


def set_page(conn: Conn, fence: list[Any], page: str | None) -> None:
    """Record which Notion page this archive is being written to. The time of the last complete archive belongs to the page:
    when the page changes (the old one is gone, a new one is being filled) that time is cleared, so the status never shows
    a half-written new page next to the old page's success."""
    conn.execute("""update engine.notion_archives set notion_page_id=%s,
                      archived_at=case when notion_page_id is distinct from %s::uuid then null else archived_at end
                    where id=%s and generation=%s""", [page, page, *fence])


def status(conn: Conn, pid: str, kind: str, doc: str) -> Row:
    row = conn.execute(
        """select state,attempts,last_error,notion_page_id,archived_at,doc_digest from engine.notion_archives
        where project_id=%s and doc_kind=%s and doc_id=%s""",
        [pid, kind, doc],
    ).fetchone()
    if not row:
        return {"state": None}
    page = row.pop("notion_page_id")
    return {**row, "url": "https://www.notion.so/" + page.hex if page else None, "archived_at": service.iso(row["archived_at"])}


def enqueue(conn: Conn, s: Row, kind: str, doc: str, digest: str, stamp: str, automatic: bool) -> Row:
    pid = str(s["project_id"])
    conn.execute(
        """insert into engine.notion_archives as a(project_id,doc_kind,doc_id,doc_digest,stamp,destination,state,automatic)
        values(%s,%s,%s,%s,%s,%s,'pending',%s)
        on conflict(project_id,doc_kind,doc_id) do update set
        notion_page_id=case when a.destination=excluded.destination then a.notion_page_id end,
        archived_at=case when a.destination=excluded.destination then a.archived_at end,
        destination=excluded.destination,doc_digest=excluded.doc_digest,stamp=excluded.stamp,
        automatic=excluded.automatic,state='pending',attempts=0,last_error=null,next_at=now(),lease_until=null,generation=gen_random_uuid()
        where a.doc_digest<>excluded.doc_digest or (a.state='failed' and not excluded.automatic)""",
        [pid, kind, doc, digest, stamp, s["destination"], automatic],
    )
    return status(conn, pid, kind, doc)


def deliver(c: Client, payload: Row, page: str | None, checkpoint: Callable[[str | None], None]) -> None:
    groups = payload["batches"]
    if not page:
        result = c.call("POST", "/pages", {"parent": payload["parent"], "properties": payload["properties"], "children": groups[0]})
        page = str(UUID(result["id"]))
        checkpoint(page)
        groups = groups[1:]
    else:
        try:
            updated = c.call("PATCH", "/pages/" + page, {"properties": payload["properties"]})
            if updated.get("archived") or updated.get("in_trash"):
                raise Failure(404)
        except Failure as error:
            if error.status != 404:
                raise
            checkpoint(None)
            return deliver(c, payload, None, checkpoint)
        author = updated.get("created_by", {}).get("id")
        children: list[str] = []
        query = ""
        while True:
            result = c.call("GET", f"/blocks/{page}/children" + query)
            children.extend(
                str(UUID(item["id"]))
                for item in result["results"]
                if item.get("created_by", {}).get("id") == author and not item.get("has_children") and item.get("type", "paragraph") == "paragraph"
            )
            if not result.get("has_more"):
                break
            query = "?" + urlencode({"start_cursor": result["next_cursor"]})
        for child in children:
            c.call("DELETE", "/blocks/" + child)
    for group in groups:
        c.call("PATCH", f"/blocks/{page}/children", {"children": group})


def consume(conn: Conn, url: str) -> None:
    # A committed stream sequence is gap-free even if two approvals commit out of order.
    rows = conn.execute("""select s.*,p.name from engine.notion_settings s join engine.projects p on p.id=s.project_id
        where enabled and auto && confirmed order by project_id for update of s skip locked""").fetchall()
    for s in rows:
        pid = str(s["project_id"])
        # Bound each scan by the committed high-water mark, even for quiet projects.
        high = must(conn.execute("select max(stream_seq) as seq from engine.outbox").fetchone())["seq"]
        if high is None or high <= s["cursor_seq"]:
            continue
        events = conn.execute(
            """select stream_seq,aggregate_id,case type when 'spec.approved' then 'spec'
            when 'task.transitioned' then 'task' else 'run' end as kind from engine.outbox
            where project_id=%s and stream_seq>%s and stream_seq<=%s and created_at>=%s and (type in ('spec.approved','test_run.imported')
            or (type='task.transitioned' and payload->>'to'='DONE')) order by stream_seq limit 50""",
            [pid, s["cursor_seq"], high, s["since"]],
        ).fetchall()
        for event in events:
            kind, doc = event["kind"], str(event["aggregate_id"])
            if kind not in s["auto"] or kind not in s["confirmed"]:
                continue
            stamp = datetime.now(UTC).isoformat()
            try:
                data = notion_docs.payload(conn, s, kind, doc, url, stamp)
            except ApiError as error:
                fleet.raise_attention(conn, f"notion:{pid}:{kind}:{doc}", "warning", error.message, project_id=pid)
                service.audit(conn, "notion_archiver", "notion.auto", f"{kind}:{doc}", error.code, None)
                continue
            enqueue(conn, s, kind, doc, data["digest"], stamp, True)
            service.audit(conn, "notion_archiver", "notion.auto", f"{kind}:{doc}", "ok", None)
        cursor = events[-1]["stream_seq"] if len(events) == 50 else high
        conn.execute("update engine.notion_settings set cursor_seq=%s where project_id=%s", [cursor, pid])


def work(cfg: Settings) -> None:
    url = cfg.public_url or ""
    with tx(cfg.db_dsn) as conn:
        try:
            c = client(conn)
        except ApiError:
            return
        consume(conn, url)
    with tx(cfg.db_dsn) as conn:
        job = conn.execute("""update engine.notion_archives set lease_until=now()+interval '2 minutes',generation=gen_random_uuid()
            where id=(select a.id from engine.notion_archives a join engine.notion_settings s using(project_id)
             where a.state='pending' and a.next_at<=now() and (lease_until is null or lease_until<now())
             and s.enabled and s.destination=a.destination and a.doc_kind=any(s.confirmed)
             and (not a.automatic or a.doc_kind=any(s.auto))
             order by a.next_at limit 1 for update of a skip locked) returning *""").fetchone()
        if not job:
            return
    pid, kind, doc = str(job["project_id"]), job["doc_kind"], job["doc_id"]
    fence = [job["id"], job["generation"]]

    def checkpoint(page: str | None) -> None:
        with tx(cfg.db_dsn) as conn:
            set_page(conn, fence, page)

    def guarded_send(*args: Any, **kwargs: Any) -> httpx.Response:
        with tx(cfg.db_dsn) as conn:
            active = conn.execute(
                """update engine.notion_archives set lease_until=now()+interval '2 minutes'
                where id=%s and generation=%s and state='pending'""",
                fence,
            ).rowcount
            if not active or client(conn).value != c.value:
                raise Failure(409)
        return httpx.request(*args, **kwargs)

    unauthorized = False
    attempts = job["attempts"] + 1
    state, message, delay = "done", None, None
    try:
        with tx(cfg.db_dsn) as conn:
            s = must(settings(conn, pid))
            data = notion_docs.payload(conn, s, kind, doc, url, job["stamp"])
            if data["digest"] != job["doc_digest"]:
                raise conflict("document_changed", "Document changed, please review and archive again")
        c.send = guarded_send
        deliver(c, data, str(job["notion_page_id"]) if job["notion_page_id"] else None, checkpoint)
    except Failure as error:
        unauthorized = error.status == 401
        delay = retry(error, attempts)
        state, message = ("pending" if delay else "failed"), str(error)
    except ApiError as error:
        state, message = "failed", error.message
    except (AttributeError, KeyError, TypeError, ValueError):
        state, message = "failed", "Invalid Notion response"
    with tx(cfg.db_dsn) as conn:
        updated = conn.execute(
            """update engine.notion_archives set state=%s,last_error=%s,attempts=%s,lease_until=null,
            next_at=now()+make_interval(secs=>%s),archived_at=case when %s::text='done' then clock_timestamp() else archived_at end
            where id=%s and generation=%s""",
            [state, message, attempts, delay or 0, state, *fence],
        ).rowcount
        if updated:
            service.audit(conn, "notion_archiver", "notion.deliver", f"{kind}:{doc}", state, None)
            if unauthorized:
                invalidate(conn, c)
            if state == "done":
                fleet.resolve_key(conn, f"notion:{pid}:{kind}:{doc}", "notion_archiver", "Archive delivered")
            if state == "failed":
                fleet.raise_attention(conn, f"notion:{pid}:{kind}:{doc}", "warning", message or "Notion archive failed", project_id=pid)
