"""PM-4 saved views (ADR-0028 §5): a named query string of the task page.

Two kinds. Mine (project_id is null): only its owner sees it, it may span projects. Shared (project_id set): everyone with a
grant on that project sees it, only the project's owners change it, and its query never names a project - it is always
applied to its own. A view stores no task data; what a user may see is decided when the query runs (PM-1), never here.

The server checks only the length and the keys of the query; it does not interpret the values."""
from __future__ import annotations

from typing import Any
from urllib.parse import parse_qsl

from cc_engine.db.conn import Conn, must
from cc_engine.domain import access, service
from cc_engine.domain.errors import ApiError, conflict, not_found

NAME_MAX = 60
QUERY_MAX = 2000
MAX_MINE = 50       # per user
MAX_SHARED = 20     # per project
QUERY_KEYS = ("project_id", "state", "priority", "agent_id", "milestone_id", "q", "sort", "group", "layout", "collapsed")


def _bad(message: str, **details: Any) -> ApiError:
    return ApiError(400, "validation_failed", message, details)


# ---------------------------------------------------------------- rules without a database
def clean_name(name: str) -> str:
    """The name as stored: trimmed, 1-60 characters."""
    name = name.strip()
    if not 1 <= len(name) <= NAME_MAX:
        raise _bad(f"檢視名稱必須是 1 到 {NAME_MAX} 個字。", field="name")
    return name


def clean_query(query: str, shared: bool) -> str:
    """The query unchanged when it is a plain query string of allowed keys; a shared view may not carry project_id."""
    if len(query) > QUERY_MAX:
        raise _bad(f"檢視的條件太長（上限 {QUERY_MAX} 個字）。", field="query")
    if any(ord(c) < 0x20 or ord(c) == 0x7F for c in query) or "#" in query or query.startswith("?"):
        raise _bad("檢視的條件必須是任務頁的 query string。", field="query")
    try:
        keys = {k for k, _v in parse_qsl(query, keep_blank_values=True, strict_parsing=bool(query))}
    except ValueError:
        raise _bad("檢視的條件必須是任務頁的 query string。", field="query") from None
    extra = sorted(keys - set(QUERY_KEYS))
    if extra:
        raise _bad("檢視的條件含有不允許的參數。", field="query", keys=extra)
    if shared and "project_id" in keys:
        raise _bad("共用的檢視只會顯示它所屬專案的任務，條件裡不能再指定專案。", field="query", keys=["project_id"])
    return query


def check_write(view: dict[str, Any] | None, user_id: Any, role: str | None) -> None:
    """May this user change or delete the view? `role` is the user's role in the view's project (None: no grant, or a view
    of mine). What the user may not see does not exist (404); a shared view they see but do not own the project of is 403."""
    if view is None:
        raise not_found("view")
    if view["project_id"] is None:
        if str(view["owner_user_id"]) != str(user_id):
            raise not_found("view")
        return
    if role is None:
        raise not_found("view")
    if role != "owner":
        raise ApiError(403, "forbidden", "owner role required")


def view_json(v: dict[str, Any], user_id: Any, role: str | None) -> dict[str, Any]:
    shared = v["project_id"] is not None
    return {"id": str(v["id"]), "name": v["name"], "project_id": str(v["project_id"]) if shared else None,
            "project_name": v.get("project_name") if shared else None, "query": v["query"],
            "can_edit": role == "owner" if shared else str(v["owner_user_id"]) == str(user_id),
            "updated_at": service.iso(v["updated_at"])}


# ---------------------------------------------------------------- database
_SELECT = """select v.*, p.name as project_name, g.role
             from engine.saved_views v
             left join engine.projects p on p.id = v.project_id
             left join engine.project_grants g on g.project_id = v.project_id and g.user_id = %(uid)s"""


def list_for(conn: Conn, user: dict[str, Any]) -> list[dict[str, Any]]:
    """My views and the shared views of the projects I hold a grant on, oldest first (no custom order: PM-4 「不做」)."""
    rows = conn.execute(_SELECT + """ where (v.project_id is null and v.owner_user_id = %(uid)s)
                                         or (v.project_id is not null and g.user_id is not null)
                                      order by v.created_at, v.id""", {"uid": user["id"]}).fetchall()
    return [view_json(r, user["id"], r["role"]) for r in rows]


def _one(conn: Conn, user: dict[str, Any], view_id: str, lock: bool = False) -> dict[str, Any] | None:
    return conn.execute(_SELECT + " where v.id = %(id)s" + (" for update of v" if lock else ""),
                        {"uid": user["id"], "id": view_id}).fetchone()


def _role_held(conn: Conn, user: dict[str, Any], project_id: Any) -> str | None:
    """My role in the project as it is committed now, kept until this transaction ends: the grant row is share-locked, so
    a revoke or a role change either was committed before (and is seen here) or waits for this write. Call it after the
    wait for the list's or the view's lock - a role read before that wait may have been taken away during it."""
    g = conn.execute("select role from engine.project_grants where user_id = %s and project_id = %s for share",
                     [user["id"], project_id]).fetchone()
    return None if g is None else str(g["role"])


def _locked_for_write(conn: Conn, user: dict[str, Any], view_id: str) -> dict[str, Any]:
    """The view, row-locked, after checking that I may change it now (the grant of a shared view is read after the lock)."""
    v = _one(conn, user, view_id, lock=True)
    role = _role_held(conn, user, v["project_id"]) if v is not None and v["project_id"] is not None else None
    check_write(v, user["id"], role)
    return must(v)


def create(conn: Conn, user: dict[str, Any], name: str, query: str, project_id: str | None) -> dict[str, Any]:
    if project_id is not None:
        access.require(conn, user, project_id, "owner")  # no grant: 404, like a project that does not exist; not owner: 403
    name, query = clean_name(name), clean_query(query, shared=project_id is not None)
    # one creator at a time per list, so two requests cannot both take the last free place
    scope = f"saved_views:project:{project_id}" if project_id is not None else f"saved_views:user:{user['id']}"
    conn.execute("select pg_advisory_xact_lock(hashtextextended(%s, 0))", [scope])
    if project_id is not None:
        # again, now that the wait is over (the check above only spares someone without the role the wait): same answers
        role = _role_held(conn, user, project_id)
        if role is None:
            raise not_found("project")
        if role != "owner":
            raise ApiError(403, "forbidden", "owner role required")
        n = must(conn.execute("select count(*) as n from engine.saved_views where project_id = %s", [project_id]).fetchone())["n"]
        if n >= MAX_SHARED:
            raise conflict("view_limit", f"這個專案已經有 {MAX_SHARED} 個共用的檢視（上限），請先刪除不用的。", limit=MAX_SHARED)
    else:
        n = must(conn.execute("select count(*) as n from engine.saved_views where project_id is null and owner_user_id = %s",
                              [user["id"]]).fetchone())["n"]
        if n >= MAX_MINE:
            raise conflict("view_limit", f"你已經有 {MAX_MINE} 個自己的檢視（上限），請先刪除不用的。", limit=MAX_MINE)
    row = must(conn.execute("""insert into engine.saved_views (owner_user_id, project_id, name, query) values (%s, %s, %s, %s)
                               returning id""", [user["id"], project_id, name, query]).fetchone())
    v = must(_one(conn, user, str(row["id"])))
    return view_json(v, user["id"], v["role"])


def update(conn: Conn, user: dict[str, Any], view_id: str, name: str | None, query: str | None) -> dict[str, Any]:
    v = _locked_for_write(conn, user, view_id)
    if name is None and query is None:
        raise _bad("沒有要修改的內容（name 或 query）。")
    new_name = v["name"] if name is None else clean_name(name)
    new_query = v["query"] if query is None else clean_query(query, shared=v["project_id"] is not None)
    conn.execute("update engine.saved_views set name = %s, query = %s, updated_at = now() where id = %s", [new_name, new_query, v["id"]])
    v = must(_one(conn, user, view_id))
    return view_json(v, user["id"], v["role"])


def delete(conn: Conn, user: dict[str, Any], view_id: str) -> None:
    v = _locked_for_write(conn, user, view_id)
    conn.execute("delete from engine.saved_views where id = %s", [v["id"]])
