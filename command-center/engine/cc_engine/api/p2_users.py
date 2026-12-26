"""ADR-0026. Membership writes share the target account's version."""

from typing import Any

from fastapi import Body, FastAPI, Request

from cc_engine import auth
from cc_engine.config import Settings
from cc_engine.db.conn import Conn, tx
from cc_engine.domain import access, service, users
from cc_engine.domain.errors import ApiError, conflict, not_found

Row = dict[str, Any]


def register(app: FastAPI, cfg: Settings, api: str) -> None:
    from cc_engine.api import app as base

    def authorize(conn: Conn, request: Request, pid: str | None = None) -> Row:
        u = base._user(conn, request)
        if not users.has_role(conn, u, "user_admin"):
            if pid is None:
                raise ApiError(403, "forbidden", "user_admin required")
            base._grant(conn, u, pid, "owner")
        return u

    def replay(conn: Conn, request: Request, u: Row, data: Row) -> tuple[str, str, str, Row | None]:
        key = base._key(request.headers.get("idempotency-key"))
        scope = f"{request.method}:{request.url.path}:{u['id']}"
        conn.execute("select pg_advisory_xact_lock(hashtextextended(%s,0))", [scope + key])
        authorize(conn, request)
        digest, prev = service.idempotent(conn, scope, key, data)
        return scope, key, digest, prev[1] if prev else None

    @app.get(api + "/users")
    def list_users(request: Request, q: str = "", page: int = 1) -> Row:
        with tx(cfg.db_dsn) as conn:
            authorize(conn, request)
            if page < 1 or page > 2**31 or "\x00" in q:
                raise base._bad("invalid search or page")
            rows = conn.execute(
                """
                select id,username,display_name,email,auth_source,disabled,last_login_at,version,
                    array(select role from engine.user_roles where user_id=u.id order by role) roles,
                    (select count(*) from engine.project_grants where user_id=u.id) project_count
                from engine.users u where strpos(lower(username),lower(%s))>0
                  or strpos(lower(display_name),lower(%s))>0 or strpos(lower(email),lower(%s))>0
                order by username,id limit 51 offset %s""",
                [q, q, q, (page - 1) * 50],
            ).fetchall()
            return {"items": rows[:50], "next_page": page + 1 if len(rows) > 50 else None}

    @app.post(api + "/users", status_code=201)
    def create_user(request: Request, body: Any = Body(None)) -> Row:
        with tx(cfg.db_dsn) as conn:
            u = authorize(conn, request)
            b = base._shape(body, {"username": str, "password": str}, {"display_name": str, "email": str}).copy()
            password = b.pop("password")
            users.validate_password(password)
            name = b["username"]
            if not name or name != name.strip() or len(name) > 128 or any("\x00" in v for v in b.values()):
                raise base._bad("invalid account fields")
            scope, key, digest, prev = replay(conn, request, u, b)
            if prev:
                return prev
            # Serialize case variants across distinct idempotency keys.
            conn.execute("select pg_advisory_xact_lock(hashtextextended(lower(%s),1))", [name])
            u = authorize(conn, request)
            if conn.execute("select 1 from engine.users where lower(username)=lower(%s)", [name]).fetchone():
                raise conflict("username_taken", "username already exists")
            row = conn.execute(
                """insert into engine.users(username,password_hash,display_name,email) values(%s,%s,%s,%s)
                                  on conflict(username) do nothing returning id,version""",
                [b["username"], auth.hash_password(password), b.get("display_name"), b.get("email")],
            ).fetchone()
            if not row:
                raise conflict("username_taken", "username already exists")
            result = {"id": str(row["id"]), "version": row["version"]}
            b.pop("email", None)
            users.record(conn, f"user:{u['username']}", "user.create", f"user:{row['id']}", None, b, request.state.cid)
            service.remember(conn, scope, key, digest, 201, result)
            return result

    @app.patch(api + "/users/{user_id}")
    def disable(request: Request, user_id: str, body: Any = Body(None)) -> Row:
        with tx(cfg.db_dsn) as conn:
            u = authorize(conn, request)
            b = base._shape(body, {"expected_version": int, "disabled": bool})
            uid = base._uuid(user_id, "user")
            row = users.lock_user(conn, uid, b["expected_version"])
            u = authorize(conn, request)
            if b["disabled"]:
                if str(u["id"]) == uid:
                    raise conflict("self_disable", "cannot disable yourself")
                users.protect_admin(conn, uid)
                users.revoke_sessions(conn, uid)
            conn.execute("update engine.users set disabled=%s,version=version+1 where id=%s", [b["disabled"], uid])
            users.record(conn, f"user:{u['username']}", "user.disabled", f"user:{uid}", row["disabled"], b["disabled"], request.state.cid)
            return {"version": row["version"] + 1, "disabled": b["disabled"]}

    @app.post(api + "/users/{user_id}/reset-password")
    def reset(request: Request, user_id: str, body: Any = Body(None)) -> Row:
        with tx(cfg.db_dsn) as conn:
            u = authorize(conn, request)
            b = base._shape(body, {"expected_version": int})
            row = users.lock_user(conn, base._uuid(user_id, "user"), b["expected_version"])
            u = authorize(conn, request)
            return users.reset_password(conn, row, f"user:{u['username']}", request.state.cid)

    @app.api_route(api + "/users/{user_id}/roles/{role}", methods=["PUT", "DELETE"])
    def roles(request: Request, user_id: str, role: str, body: Any = Body(None)) -> Row:
        with tx(cfg.db_dsn) as conn:
            u = authorize(conn, request)
            uid = base._uuid(user_id, "user")
            if uid == str(u["id"]):
                raise conflict("self_role", "cannot edit your own global roles")
            b = base._shape(body, {"expected_version": int})
            row = users.lock_user(conn, uid, b["expected_version"])
            u = authorize(conn, request)
            users.change_role(conn, uid, role, request.method == "PUT", f"user:{u['username']}", request.state.cid)
            return {"version": row["version"] + 1}

    @app.get(api + "/projects/{project_id}/members")
    def members(request: Request, project_id: str, username: str | None = None) -> Row:
        return read_members(request, project_id, None, username)

    @app.get(api + "/projects/{project_id}/members/{user_id}")
    def get_member(request: Request, project_id: str, user_id: str) -> Row:
        return read_members(request, project_id, user_id, None)

    def read_members(request: Request, project_id: str, user_id: str | None, username: str | None) -> Row:
        with tx(cfg.db_dsn) as conn:
            pid = base._uuid(project_id, "project")
            if user_id is None and username is None:
                # the plain list: anyone on the project may see who else is on it (ADR-0026 §2.2). Looking a person up by
                # name or id reaches accounts outside the project and stays with the owner / user_admin.
                u = base._user(conn, request)
                if not users.has_role(conn, u, "user_admin"):
                    base._grant(conn, u, pid, "viewer")
            else:
                authorize(conn, request, pid)
            if not conn.execute("select 1 from engine.projects where id=%s", [pid]).fetchone():
                raise not_found("project")
            if username is not None and "\x00" in username:
                raise base._bad("invalid username")
            uid = base._uuid(user_id, "user") if user_id is not None else None
            rows = conn.execute(
                """select u.id user_id,u.username,u.display_name,u.version,g.role from engine.users u
                                 left join engine.project_grants g on g.user_id=u.id and g.project_id=%s
                                 where u.id=%s or u.username=%s
                                    or (%s::uuid is null and %s::text is null and g.role is not null)
                                 order by u.username""",
                [pid, uid, username, uid, username],
            ).fetchall()
            if uid is None:
                return {"items": rows}
            if not rows:
                raise not_found("user")
            return rows[0]

    @app.api_route(api + "/projects/{project_id}/members/{user_id}", methods=["PUT", "DELETE"])
    def member(request: Request, project_id: str, user_id: str, body: Any = Body(None)) -> Row:
        with tx(cfg.db_dsn) as conn:
            pid = base._uuid(project_id, "project")
            authorize(conn, request, pid)
            uid = base._uuid(user_id, "user")
            b = base._shape(body, {"expected_version": int, **({"role": str} if request.method == "PUT" else {})})
            row = users.lock_user(conn, uid, b["expected_version"])
            if not conn.execute("select id from engine.projects where id=%s for update", [pid]).fetchone():
                raise not_found("project")
            # A concurrent owner change may have revoked our grant or session while we waited.
            u = authorize(conn, request, pid)
            users.change_member(conn, uid, pid, b.get("role"), f"user:{u['username']}", request.state.cid)
            return {"version": row["version"] + 1, "role": b.get("role")}

    @app.get(api + "/default-grants")
    def rules(request: Request) -> Row:
        with tx(cfg.db_dsn) as conn:
            authorize(conn, request)
            return {"items": conn.execute("select id,user_id,role,created_by,created_at from engine.default_grants order by created_at,id").fetchall()}

    @app.post(api + "/default-grants", status_code=201)
    @app.delete(api + "/default-grants")
    def rule(request: Request, body: Any = Body(None)) -> Row:
        with tx(cfg.db_dsn) as conn:
            u = authorize(conn, request)
            add = request.method == "POST"
            b = base._shape(body, {"user_id": str, **({"role": str} if add else {})})
            uid = base._uuid(b["user_id"], "user")
            scope, key, digest, prev = replay(conn, request, u, b)
            if prev:
                return prev
            if not conn.execute("select id from engine.users where id=%s for update", [uid]).fetchone():
                raise not_found("user")
            u = authorize(conn, request)
            if add:
                if b["role"] not in access.RANK:
                    raise base._bad("invalid role")
                row = conn.execute(
                    """insert into engine.default_grants(user_id,role,created_by) values(%s,%s,%s)
                                      on conflict(user_id) do nothing returning id,role""",
                    [uid, b["role"], u["id"]],
                ).fetchone()
                if not row:
                    raise conflict("rule_exists", "rule already exists")
            else:
                row = conn.execute("delete from engine.default_grants where user_id=%s returning id,role", [uid]).fetchone()
                if not row:
                    raise not_found("rule")
            result = {"id": str(row["id"]), "user_id": uid, "role": row["role"]}
            users.record(
                conn,
                f"user:{u['username']}",
                "default_grant.create" if add else "default_grant.delete",
                f"default_grant:{row['id']}",
                None if add else result,
                result if add else None,
                request.state.cid,
            )
            service.remember(conn, scope, key, digest, 201 if add else 200, result)
            return result

    @app.post(api + "/default-grants/apply")
    def apply(request: Request, body: Any = Body(None)) -> Row:
        with tx(cfg.db_dsn) as conn:
            u = authorize(conn, request)
            b = base._shape(body, {"confirm": bool})
            if not b["confirm"]:
                raise base._bad("explicit confirmation required")
            scope, key, digest, prev = replay(conn, request, u, b)
            if prev:
                return prev
            added = users.apply_default_grants(conn, None)
            result = {"added": added}
            users.record(conn, f"user:{u['username']}", "default_grants.apply", "projects:all", {"added": 0}, result, request.state.cid)
            service.remember(conn, scope, key, digest, 200, result)
            return result
