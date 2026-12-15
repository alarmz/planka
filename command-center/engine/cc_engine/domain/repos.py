"""Repo connections and targets (ADR-0019): which GitLab a project's broker talks to.

Secrets live only in server files `$CC_SECRETS_DIR/gitlab/<secret_ref>/{token,ca.crt,webhook}` that operators place; the API
reports presence, never content. A file that is world-readable or a symlink is refused (`bad_mode`).
"""
from __future__ import annotations

import hmac
import os
import re
import stat
from pathlib import Path
from typing import Any

from cc_engine.adapters import git_gitlab

NAME = re.compile(r"[a-z0-9][a-z0-9-]{0,39}")
FILES = {"token": "token", "ca": "ca.crt", "webhook": "webhook"}


class SecretUnavailable(Exception):
    """A connection secret is missing, unreadable or unsafe. The message never contains secret content."""


def valid_name(s: str) -> bool:
    return isinstance(s, str) and NAME.fullmatch(s) is not None


def secrets_dir() -> Path:
    return Path(os.environ.get("CC_SECRETS_DIR", "/run/cc/secrets"))


def allowed_hosts() -> tuple[str, ...]:
    return tuple(h for h in os.environ.get("CC_GITLAB_ALLOWED_HOSTS", ",".join(git_gitlab.DEFAULT_HOSTS)).split(",") if h)


def _path(root: Path, ref: str, kind: str) -> Path | None:
    if not valid_name(ref) or kind not in FILES:
        return None
    return Path(root) / "gitlab" / ref / FILES[kind]


def _state(p: Path | None) -> str:
    if p is None:
        return "missing"
    try:
        st = os.lstat(p)
    except OSError:
        return "missing"
    if not stat.S_ISREG(st.st_mode) or st.st_mode & stat.S_IRWXO:
        return "bad_mode"
    return "present"


def secret_status(root: Path, ref: str) -> dict[str, str]:
    return {kind: _state(_path(root, ref, kind)) for kind in FILES}


def secret_path(root: Path, ref: str, kind: str) -> Path:
    p = _path(root, ref, kind)
    state = _state(p)
    if p is None or state != "present":
        raise SecretUnavailable(f"{kind} of connection secret '{ref if valid_name(ref) else '?'}' is {state}")
    return p


def read_secret(root: Path, ref: str, kind: str) -> str:
    p = secret_path(root, ref, kind)
    try:
        return p.read_text().strip()
    except OSError:
        raise SecretUnavailable(f"{kind} of connection secret '{ref}' is unreadable") from None


def build_config(conn_row: dict[str, Any], target_row: dict[str, Any], root: Path, hosts: tuple[str, ...]) -> git_gitlab.GitLabConfig:
    ref = str(conn_row["secret_ref"])
    return git_gitlab.GitLabConfig(url=str(conn_row["base_url"]), project_id=int(target_row["gitlab_project_id"]),
                                   project_path=str(target_row["project_path"]), token=read_secret(root, ref, "token"),
                                   ca_file=str(secret_path(root, ref, "ca")), allowed_hosts=hosts)


def match_webhook(connections: list[dict[str, Any]], token: str, root: Path) -> dict[str, Any] | None:
    """The connection whose webhook secret equals `token` (constant-time compare against every one)."""
    found = None
    given = (token or "").encode()
    for c in connections:
        try:
            secret = read_secret(root, str(c["secret_ref"]), "webhook").encode()
        except SecretUnavailable:
            continue
        if given and hmac.compare_digest(given, secret) and found is None:
            found = c
    return found


# -- database --------------------------------------------------------------------------------------------------------------
TARGET_SQL = """select t.id, t.connection_id, t.gitlab_project_id, t.project_path, t.mirror_key, t.last_check, t.version,
                       c.name as connection_name, c.base_url, c.public_url, c.secret_ref
                from engine.repo_targets t join engine.repo_connections c on c.id = t.connection_id"""
_BOUND = " where exists (select 1 from engine.projects p where p.repo_target_id = t.id and p.repo_binding = 'gitlab') order by t.created_at, t.id"
BOUND_SQL = TARGET_SQL + _BOUND


def config_for_row(row: dict[str, Any]) -> git_gitlab.GitLabConfig:
    return build_config(row, row, secrets_dir(), allowed_hosts())


def target_of_project(conn: Any, project_id: Any) -> dict[str, Any] | None:
    row: dict[str, Any] | None = conn.execute(
        f"{TARGET_SQL} join engine.projects p on p.repo_target_id = t.id where p.id = %s and p.repo_binding = 'gitlab'", [project_id]).fetchone()
    return row


def bound_targets(conn: Any) -> list[dict[str, Any]]:
    """Targets at least one project is bound to (the broker works only for those)."""
    rows: list[dict[str, Any]] = conn.execute(BOUND_SQL).fetchall()
    return rows


def sandbox_target(conn: Any) -> str | None:
    """The `sandbox` connection's first target (created by the Engine's env bootstrap); the admin CLI default."""
    row = conn.execute("""select t.id from engine.repo_targets t join engine.repo_connections c on c.id = t.connection_id
                          where c.name = 'sandbox' order by t.created_at, t.id limit 1""").fetchone()
    return str(row["id"]) if row else None


def bootstrap_from_env(conn: Any, env: dict[str, str] | None = None) -> str | None:
    """ADR-0019 §2.1: the S4 sandbox configured by env (scripts/gitlab-up.sh) becomes the `sandbox` connection + target, once.
    Its mirror key stays `gl-<project id>` so tasks in flight keep their refs. Unbound-target GitLab projects point at it."""
    e = dict(os.environ) if env is None else env
    url, pid = e.get("CC_GITLAB_INTERNAL_URL"), e.get("CC_GITLAB_PROJECT_ID")
    if not url or not pid or not pid.isdigit():
        return None
    conn.execute("""insert into engine.repo_connections (name, base_url, public_url, secret_ref, created_by)
                    values ('sandbox', %s, %s, 'sandbox', 'env-bootstrap') on conflict (name) do nothing""",
                 [url, e.get("CC_GITLAB_PUBLIC_URL") or None])
    c = conn.execute("select id from engine.repo_connections where name = 'sandbox'").fetchone()
    conn.execute("""insert into engine.repo_targets (connection_id, gitlab_project_id, project_path, mirror_key, created_by)
                    values (%s, %s, %s, %s, 'env-bootstrap') on conflict do nothing""",
                 [c["id"], int(pid), e.get("CC_GITLAB_PROJECT_PATH", "cc-sandbox/app"), f"gl-{int(pid)}"])
    t = conn.execute("select id from engine.repo_targets where connection_id = %s and gitlab_project_id = %s", [c["id"], int(pid)]).fetchone()
    conn.execute("update engine.projects set repo_target_id = %s where repo_binding = 'gitlab' and repo_target_id is null", [t["id"]])
    return str(t["id"])


def check_ok(row: dict[str, Any] | None) -> bool:
    lc = (row or {}).get("last_check") or {}
    return bool(lc.get("ok"))


def bind(conn: Any, project_id: Any, kind: str | None, target_id: Any, actor: str, cid: str | None, *, require_check: bool) -> dict[str, Any]:
    """ADR-0013 §1 / ADR-0019 §2.3: bind a project to `local`, a GitLab repo target, or nothing. Never under running work: once
    any attempt exists the binding is fixed. The UI path requires the target's last connection check to have passed."""
    from cc_engine.domain import service
    from cc_engine.domain.errors import ApiError, conflict, not_found

    if kind not in ("local", "gitlab", None):
        raise ApiError(400, "validation_failed", "kind must be local, gitlab or null")
    p = conn.execute("select id, repo_binding, repo_target_id from engine.projects where id = %s for update", [project_id]).fetchone()
    if p is None:
        raise not_found("project")
    tgt = None
    if kind == "gitlab":
        if target_id is None:
            raise ApiError(400, "validation_failed", "a GitLab binding needs a repo target")
        tgt = conn.execute(f"{TARGET_SQL} where t.id = %s", [target_id]).fetchone()
        if tgt is None:
            raise not_found("repo target")
        if require_check and not check_ok(tgt):
            raise conflict("target_not_checked", "the repo target's connection check has not passed: run 測試連線 first")
    new_target = tgt["id"] if tgt else None
    if (p["repo_binding"], str(p["repo_target_id"] or "")) != (kind, str(new_target or "")):
        busy = conn.execute("select 1 from engine.attempts x join engine.tasks t on t.id = x.task_id where t.project_id = %s limit 1",
                            [project_id]).fetchone()
        if busy:
            raise conflict("binding_locked", "the project already has work: its repository can no longer change")
        conn.execute("update engine.projects set repo_binding = %s, repo_target_id = %s where id = %s", [kind, new_target, project_id])
        before = f"{p['repo_binding']}:{p['repo_target_id'] or '-'}"
        after = f"{kind}:{new_target or '-'}"
        service.audit(conn, actor, "project.repo_bind", f"project:{project_id}", f"{before} -> {after}", cid)
    return {"project_id": str(project_id), "repo_binding": kind, "repo_target_id": str(new_target) if new_target else None}


# -- API views and 測試連線 --------------------------------------------------------------------------------------------------
def is_repo_admin(conn: Any, user: dict[str, Any]) -> bool:
    return conn.execute("select 1 from engine.user_roles where user_id = %s and role = 'repo_admin'", [user["id"]]).fetchone() is not None


def _iso(v: Any) -> str | None:
    return v.isoformat() if v is not None else None


def target_json(t: dict[str, Any], bound_projects: int | None = None) -> dict[str, Any]:
    out = {"id": str(t["id"]), "connection_id": str(t["connection_id"]), "gitlab_project_id": t["gitlab_project_id"],
           "project_path": t["project_path"], "last_check": t.get("last_check"), "check_ok": check_ok(t), "version": t["version"]}
    if bound_projects is not None:
        out["bound_projects"] = bound_projects
    return out


def connection_json(c: dict[str, Any], targets: list[dict[str, Any]]) -> dict[str, Any]:
    return {"id": str(c["id"]), "name": c["name"], "base_url": c["base_url"], "public_url": c.get("public_url"),
            "secret_ref": c["secret_ref"], "secrets": secret_status(secrets_dir(), str(c["secret_ref"])), "version": c["version"],
            "created_by": c["created_by"], "created_at": _iso(c.get("created_at")), "targets": targets}


def settings_view(conn: Any) -> dict[str, Any]:
    conns = conn.execute("select * from engine.repo_connections order by created_at, name").fetchall()
    tgts = conn.execute("""select t.*, (select count(*) from engine.projects p where p.repo_target_id = t.id)::int as n
                           from engine.repo_targets t order by t.created_at, t.id""").fetchall()
    by: dict[str, list[dict[str, Any]]] = {}
    for t in tgts:
        by.setdefault(str(t["connection_id"]), []).append(target_json(t, t["n"]))
    return {"connections": [connection_json(c, by.get(str(c["id"]), [])) for c in conns], "allowed_hosts": list(allowed_hosts())}


def validate_url(v: Any, field: str, *, required: bool) -> str | None:
    import urllib.parse

    from cc_engine.domain.errors import ApiError
    if v is None and not required:
        return None
    u = urllib.parse.urlsplit(str(v or ""))
    ok = (u.scheme == "https" and not u.username and not u.password and not u.query and not u.fragment and u.path in ("", "/")
          and bool(u.hostname))
    if not ok:
        raise ApiError(400, "validation_failed", f"{field} must be https://host[:port] without path or credentials", {"field": field})
    if field == "base_url" and u.hostname not in allowed_hosts():
        raise ApiError(400, "validation_failed", "this GitLab host is not on the server allowlist (CC_GITLAB_ALLOWED_HOSTS)",
                       {"field": field, "allowed_hosts": list(allowed_hosts())})
    return str(v).rstrip("/")


def run_check(row: dict[str, Any], transport: Any = None) -> dict[str, Any]:
    """測試連線 for one target (network; call with no transaction open). Secrets first: a missing file skips everything else."""
    from datetime import UTC, datetime

    from cc_engine.domain import repo_check
    st = secret_status(secrets_dir(), str(row["secret_ref"]))
    bad = [f"{k} {v}" for k, v in st.items() if v != "present"]
    skipped = [{"name": n, "status": "skipped", "detail": ""} for n in repo_check.ORDER]
    if bad:
        return {"ok": False, "checked_at": datetime.now(UTC).isoformat(),
                "checks": [{"name": "secrets", "status": "fail", "detail": "伺服器上的 secret 檔案不可用：" + "、".join(bad)}, *skipped]}
    first = {"name": "secrets", "status": "pass", "detail": "token、CA、webhook secret 檔案都在"}
    try:
        cfg = config_for_row(row)
    except (ValueError, SecretUnavailable) as e:
        msg = "主機不在允許清單內" if "allow-listed" in str(e) else "設定無效"
        return {"ok": False, "checked_at": datetime.now(UTC).isoformat(),
                "checks": [first, {"name": "tls", "status": "fail", "detail": msg}, *skipped[1:]]}
    res = repo_check.check(cfg, transport)
    res["checks"].insert(0, first)
    return res
