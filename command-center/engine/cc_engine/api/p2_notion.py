"""Write-only Notion credentials, project destinations and owner consent."""

from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlsplit

from fastapi import Body, FastAPI, Header, Request

from cc_engine import auth
from cc_engine.config import Settings
from cc_engine.db.conn import Conn, must, tx
from cc_engine.domain import notion as n
from cc_engine.domain import notion_docs as docs
from cc_engine.domain import secretbox, service, users
from cc_engine.domain.errors import ApiError, conflict, not_found

Row = dict[str, Any]
throttle = auth.RateLimiter(20, 60)


def admin(conn: Conn, u: Row) -> None:
    if not users.has_role(conn, u, "repo_admin"):
        raise ApiError(403, "forbidden", "repo_admin required")


def audit(conn: Conn, u: Row, request: Request, action: str, obj: str = "integration:notion") -> None:
    service.audit(conn, f"user:{u['username']}", "notion." + action, obj, "ok", request.state.cid)


def summary(conn: Conn) -> Row:
    row = n.current(conn)
    try:
        source, value = n.credential(row)
        state = "configured" if value else "unset"
    except ApiError:
        source, value, state = ("file" if (n.root() / "notion/token").exists() else "database"), "", "invalid"
    if source == "file" and n.file_invalid(value):
        state = "invalid"
    if source != "database":
        row = None
    return {
        "status": "invalid" if row and row["invalid"] else state,
        "last4": value[-4:] or None,
        "source": source,
        "configured_by": row["username"] if row else None,
        "configured_at": service.iso(row["configured_at"]) if row else None,
        "fake": n.endpoint() != n.BASE,
    }


def project_summary(s: Row | None) -> Row:
    if not s:
        return {"version": 0, "enabled": False, "auto": [], "confirmed": [], "destination": None, "kind": None}
    return {k: s[k] for k in ("version", "enabled", "auto", "confirmed", "destination", "kind")}


def register(app: FastAPI, cfg: Settings, api: str) -> None:
    from cc_engine.api import app as base

    global_path = api + "/integrations/notion"
    project = api + "/projects/{project_id}/notion"
    document = project + "/{kind}/{doc_id}"

    def user(conn: Conn, request: Request) -> Row:
        if base._bearer(request.headers.get("authorization")):
            raise ApiError(401, "unauthenticated", "session required")
        return base._user(conn, request)

    @app.get(global_path)
    def notion_status(request: Request) -> Row:
        with tx(cfg.db_dsn) as conn:
            admin(conn, user(conn, request))
            return summary(conn)

    @app.put(global_path + "/credential")
    @app.delete(global_path + "/credential")
    def notion_credential(request: Request, body: Any = Body(...)) -> Row:
        remove = request.method == "DELETE"
        with tx(cfg.db_dsn) as conn:
            u = user(conn, request)
            admin(conn, u)
            public = urlsplit(cfg.public_url or "")
            local = public.scheme == "http" and public.hostname in ("localhost", "127.0.0.1")
            if not remove and cfg.public_url and not local and request.url.scheme != "https":
                raise ApiError(403, "tls_required", "HTTPS required")
            if u["auth_source"] != "local":
                raise ApiError(403, "forbidden", "這個動作需要本機帳號")
            if not isinstance(body, dict) or set(body) != ({"password"} if remove else {"password", "key"}):
                raise base._bad("Invalid credential fields")
            password = body["password"]
            stored = must(conn.execute("select password_hash from engine.users where id=%s", [u["id"]]).fetchone())["password_hash"]
            if not (isinstance(password, str) and stored and throttle.allow(str(u["id"])) and auth.verify_password(password, stored)):
                raise ApiError(403, "forbidden", "Password verification failed")
            if remove:
                if (n.root() / "notion/token").exists():
                    raise conflict("file_credential", "Remove the Notion token file from the server first")
                conn.execute("delete from engine.integration_secrets where integration='notion'")
            else:
                value = body["key"]
                if not isinstance(value, str) or not 8 <= len(value) <= 1024 or not value.isascii() or not value.isprintable() or " " in value:
                    raise base._bad("Invalid Notion credential")
                try:
                    encrypted = secretbox.seal(secretbox.load(n.root() / "master.key"), value.encode())
                except ValueError as error:
                    raise conflict("master_key_unavailable", str(error)) from None
                conn.execute(
                    """insert into engine.integration_secrets(integration,ciphertext,configured_by) values('notion',%s,%s)
                    on conflict(integration) do update set ciphertext=excluded.ciphertext,configured_by=excluded.configured_by,
                    configured_at=clock_timestamp(),invalid=false""",
                    [encrypted, u["id"]],
                )
            if not (n.root() / "notion/token").exists():
                conn.execute("update engine.notion_settings set confirmed='{}',version=version+1")
                conn.execute("delete from engine.notion_previews")
                conn.execute("""update engine.notion_archives set state='failed',last_error='credential changed',generation=gen_random_uuid()
                    where state='pending'""")
            audit(conn, u, request, "remove" if remove else "configure")
            return summary(conn)

    @app.post(global_path + "/test")
    def notion_test(request: Request) -> Row:
        with tx(cfg.db_dsn) as conn:
            u = user(conn, request)
            admin(conn, u)
            c = n.client(conn)
        invalid = False
        try:
            c.check_identity()
        except n.Failure as error:
            if error.status != 401:
                raise ApiError(502, "notion_unavailable", str(error)) from None
            invalid = True
        with tx(cfg.db_dsn) as conn:
            admin(conn, user(conn, request))
            source, value = n.credential(n.current(conn))
            if value != c.value:
                raise conflict("credential_changed", "Retry connection test")
            if source == "database":
                conn.execute("update engine.integration_secrets set invalid=%s", [invalid])
            elif source == "file":
                n.set_file_status(value, invalid)
            audit(conn, u, request, "test")
            result = summary(conn)
            if invalid:
                result["status"] = "invalid"
            return result

    @app.get(project)
    def notion_project(project_id: str, request: Request) -> Row:
        with tx(cfg.db_dsn) as conn:
            pid = base._uuid(project_id, "project")
            base._grant(conn, user(conn, request), pid)
            return project_summary(n.settings(conn, pid))

    def shared(pid: str, request: Request, database: str | None = None) -> tuple[list[Row], str | None]:
        with tx(cfg.db_dsn) as conn:
            base._grant(conn, user(conn, request), pid, "owner")
            c = n.client(conn)
        try:
            items = n.destinations(c)
            title = None
            if database and any(x["kind"] == "database" and x["id"] == database for x in items):
                title = n.database_title(c, database)
            return items, title
        except n.Failure as error:
            if error.status == 401:
                with tx(cfg.db_dsn) as conn:
                    n.invalidate(conn, c)
            raise ApiError(502, "notion_unavailable", str(error)) from None

    @app.get(project + "/destinations")
    def notion_destinations(project_id: str, request: Request) -> Row:
        items, _ = shared(base._uuid(project_id, "project"), request)
        return {"items": items, "hint": "Share a page or database with the Notion integration first"}

    @app.put(project)
    def notion_settings(project_id: str, request: Request, body: Any = Body(...)) -> Row:
        pid = base._uuid(project_id, "project")
        b = base._shape(body, {"expected_version": int, "destination": str, "kind": str, "auto": list, "enabled": bool})
        dest = base._valid_uuid(b["destination"], "destination")
        if b["kind"] not in ("page", "database") or any(x not in ("spec", "task", "run") for x in b["auto"]):
            raise base._bad("Invalid destination or automatic document kind")
        title = None
        if b["enabled"]:
            items, title = shared(pid, request, dest if b["kind"] == "database" else None)
            if not any(x["id"] == dest and x["kind"] == b["kind"] for x in items):
                raise conflict("not_shared", "Share the destination with the Notion integration first")
        with tx(cfg.db_dsn) as conn:
            u = user(conn, request)
            base._grant(conn, u, pid, "owner")
            conn.execute("select id from engine.projects where id=%s for update", [pid])
            old = n.settings(conn, pid)
            if b["expected_version"] != project_summary(old)["version"]:
                raise conflict("version_conflict", "Stale Notion settings")
            changed = not old or str(old["destination"]) != dest or old["kind"] != b["kind"]
            if not b["enabled"] and changed:
                raise base._bad("Disable the existing destination without changing it")
            conn.execute(
                """insert into engine.notion_settings as s(project_id,destination,kind,auto,enabled,title_column) values(%s,%s,%s,%s,%s,%s)
              on conflict(project_id) do update set version=s.version+1,destination=excluded.destination,kind=excluded.kind,
              auto=excluded.auto,enabled=excluded.enabled,title_column=excluded.title_column,
              since=case when %s or (not s.enabled and excluded.enabled) then clock_timestamp() else s.since end,
              confirmed=case when %s then '{}' else s.confirmed end""",
                [pid, dest, b["kind"], b["auto"], b["enabled"], title, changed, changed],
            )
            conn.execute("delete from engine.notion_previews where project_id=%s", [pid])
            conn.execute(
                """update engine.notion_archives set state='failed',generation=gen_random_uuid(),last_error='delivery disabled'
                where project_id=%s and state='pending' and (%s or (automatic and not (doc_kind=any(%s::text[]))))""",
                [pid, changed or not b["enabled"], b["auto"]],
            )
            audit(conn, u, request, "settings", "project:" + pid)
            return project_summary(n.settings(conn, pid))

    def identify(conn: Conn, request: Request, project_id: str, kind: str, doc_id: str, need: str) -> tuple[Row, str, str, str]:
        u = user(conn, request)
        pid = base._uuid(project_id, "project")
        role = base._grant(conn, u, pid, need)
        if kind == "adr":
            admin(conn, u)
        elif kind in ("spec", "task", "run"):
            doc_id = base._uuid(doc_id, "document")
        else:
            raise not_found("document")
        return u, pid, doc_id, role

    @app.get(project + "/adrs")
    def notion_adrs(project_id: str, request: Request) -> Row:
        with tx(cfg.db_dsn) as conn:
            u = user(conn, request)
            base._grant(conn, u, base._uuid(project_id, "project"), "operator")
            admin(conn, u)
            return {"items": docs.adr_choices()}

    @app.get(document)
    def notion_archive_status(project_id: str, kind: str, doc_id: str, request: Request) -> Row:
        with tx(cfg.db_dsn) as conn:
            _, pid, doc, _ = identify(conn, request, project_id, kind, doc_id, "viewer")
            return n.status(conn, pid, kind, doc)

    @app.post(document + "/preview")
    @app.post(document + "/archive")
    def notion_archive(project_id: str, kind: str, doc_id: str, request: Request, body: Any = Body(None), idempotency_key: str | None = Header(None)) -> Row:
        preview = request.url.path.endswith("/preview")
        with tx(cfg.db_dsn) as conn:
            u, pid, doc, role = identify(conn, request, project_id, kind, doc_id, "operator")
            s = n.settings(conn, pid)
            if not s or not s["enabled"]:
                raise conflict("disabled", "Enable a destination first")
            n.client(conn)
            b = base._shape({} if body is None else body, {}, {"confirm": str})
            scope = f"notion:{pid}:{kind}:{doc}:{u['id']}"
            key = "" if preview else base._key(idempotency_key)
            digest = ""
            if not preview:
                digest, prev = service.idempotent(conn, scope, key, b)
                if prev:
                    return prev[1]
            args = [pid, kind, doc, u["id"]]
            prior = conn.execute(
                """select digest,stamp from engine.notion_previews where project_id=%s and doc_kind=%s
                                  and doc_id=%s and user_id=%s""",
                args,
            ).fetchone()
            stamp = prior["stamp"] if prior and not preview and "confirm" in b else datetime.now(UTC).isoformat()
            payload = docs.payload(conn, s, kind, doc, cfg.public_url or "", stamp)
            if preview:
                conn.execute(
                    """insert into engine.notion_previews values(%s,%s,%s,%s,%s,%s)
                    on conflict(project_id,doc_kind,doc_id,user_id) do update set digest=excluded.digest,stamp=excluded.stamp""",
                    [*args, payload["digest"], stamp],
                )
                audit(conn, u, request, "preview", f"{kind}:{doc}")
                return payload
            if kind not in s["confirmed"] or "confirm" in b:
                if role != "owner" or not prior or prior["digest"] != payload["digest"] or b.get("confirm") != payload["digest"]:
                    raise conflict("preview_required", "Owner must preview and confirm this document")
                if kind not in s["confirmed"]:
                    conn.execute("update engine.notion_settings set confirmed=array_append(confirmed,%s) where project_id=%s", [kind, pid])
            conn.execute("delete from engine.notion_previews where project_id=%s and doc_kind=%s and doc_id=%s and user_id=%s", args)
            result = n.enqueue(conn, s, kind, doc, payload["digest"], stamp, False)
            audit(conn, u, request, "archive", f"{kind}:{doc}")
            service.remember(conn, scope, key, digest, 200, result)
            return result
