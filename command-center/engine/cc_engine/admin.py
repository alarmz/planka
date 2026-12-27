"""`python -m cc_engine.admin <sub>` (ADR-0010 §2): host-side administration of the isolated stack. One JSON line on stdout.

Secrets never go to stdout: runner tokens are written to a 0600 file, the Planka service API key into the 0600 env file.
Runs with the Engine owner DSN (CC_ENGINE_DB_DSN) and, for Planka setup, the stack's synthetic admin (CC_ADMIN_*).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import sys
from pathlib import Path
from typing import Any
from uuid import UUID

from cc_engine import auth
from cc_engine.adapters.planka.client import Planka, PlankaError, admin_login
from cc_engine.db import migrate
from cc_engine.db.conn import must, tx
from cc_engine.domain import runner_gateway, service, users
from cc_engine.scheduler.claim import token_hash

UNIX_USERS = {f"{p}-{s}" for p in ("claude", "codex") for s in ("ai01", "ai02", "mis", "alarmchang")}  # contract Agent.unix_user
SERVICE_USERNAME = "cc_engine_svc"
ROOT = Path(__file__).resolve().parents[2]


def out(obj: dict[str, Any]) -> int:
    print(json.dumps(obj))
    return 0


def dsn() -> str:
    return os.environ["CC_ENGINE_DB_DSN"]


def env_file() -> Path:
    return Path(os.environ.get("CC_ENV_FILE", ROOT / ".state" / "s1.env"))


def set_env_key(key: str, value: str) -> None:
    """Replace or append KEY=value in the 0600 stack env file (never printed)."""
    f = env_file()
    lines = [ln for ln in f.read_text().splitlines() if not ln.startswith(f"{key}=")] if f.exists() else []
    lines.append(f"{key}={value}")
    f.write_text("\n".join(lines) + "\n")
    f.chmod(0o600)


# ---------------------------------------------------------------- Planka admin session (cached; 10 logins/60 s limit)
def planka_url() -> str:
    return os.environ.get("CC_PLANKA_URL") or f"http://127.0.0.1:{os.environ['CC_PLANKA_PORT']}"


def planka_admin() -> Planka:
    cache = ROOT / ".state" / f"{os.environ['CC_STACK_NAME']}.planka-admin-token"  # shared with the test kits, 0600
    if cache.exists():
        p = Planka(planka_url(), bearer=cache.read_text().strip())
        try:
            p.me()
            return p
        except PlankaError:
            pass
    tok = admin_login(planka_url(), os.environ["CC_ADMIN_EMAIL"], os.environ["CC_ADMIN_PASSWORD"])
    cache.touch(mode=0o600)
    cache.write_text(tok)
    return Planka(planka_url(), bearer=tok)


# ---------------------------------------------------------------- subcommands
def cmd_migrate(_: argparse.Namespace) -> int:
    migrate.upgrade(dsn())
    return out({"migrated": True})


def cmd_ensure_user(a: argparse.Namespace) -> int:
    pw = os.environ.get(a.password_env, "")
    if len(pw) < 12:
        print(f"{a.password_env} missing or shorter than 12 chars", file=sys.stderr)
        return 2
    with tx(dsn()) as conn:
        old = conn.execute("select id, password_hash, auth_source from engine.users where username = %s for update", [a.username]).fetchone()
        if old and old["auth_source"] != "local":
            print("AD account", file=sys.stderr)
            return 2
        if old and old["password_hash"] and auth.verify_password(pw, old["password_hash"]):  # unchanged: keep the hash and the sessions
            return out({"user_id": str(old["id"])})
        r = conn.execute("""insert into engine.users (username, password_hash) values (%s, %s)
                            on conflict (username) do update set password_hash = excluded.password_hash,
                            must_change_password=false, version=users.version+1 where users.auth_source='local' returning id""",
                         [a.username, auth.hash_password(pw)]).fetchone()
        r = must(r)
        # SPEC §11: a new password ends every session opened with the old one (internal review S5)
        conn.execute("delete from engine.sessions where user_id = %s", [r["id"]])
    return out({"user_id": str(r["id"])})


def cmd_disable_user(a: argparse.Namespace) -> int:
    """Disable a user and end all their sessions at once (SPEC §11 session revocation, internal review S5)."""
    with tx(dsn()) as conn:
        r = conn.execute("update engine.users set disabled = true where username = %s returning id", [a.username]).fetchone()
        if r is None:
            print("no such user", file=sys.stderr)
            return 2
        conn.execute("delete from engine.sessions where user_id = %s", [r["id"]])
    return out({"user_id": str(r["id"]), "disabled": True})


def cmd_link_planka_user(a: argparse.Namespace) -> int:
    """State which Planka user acts for a Command Center user on boards (ADR-0010 §3 step 4). This command is the only way
    an account gets one (ADR-0023 §2.6): nothing is derived from an e-mail address. One Planka user acts for one account."""
    pk = planka_admin()
    found = [u for u in pk.req("GET", "/api/users")["items"] if a.planka_identifier in (u.get("email"), u.get("username"))]
    if not found:
        print("no such Planka user", file=sys.stderr)
        return 2
    if len(found) > 1:
        print("more than one Planka user has that e-mail address or user name; use one that names only the user you mean", file=sys.stderr)
        return 2
    planka_id = str(found[0]["id"])
    with tx(dsn()) as conn:
        me = conn.execute("select id, planka_user_id from engine.users where username = %s for update", [a.username]).fetchone()
        if me is None:
            print("no such Command Center user", file=sys.stderr)
            return 2
        holder = conn.execute("select username from engine.users where planka_user_id = %s and id <> %s", [planka_id, me["id"]]).fetchone()
        if holder is not None:
            print(f"that Planka user already acts for {holder['username']}; run unlink-planka-user --username {holder['username']} first",
                  file=sys.stderr)
            return 2
        if me["planka_user_id"] != planka_id:
            conn.execute("update engine.users set planka_user_id = %s where id = %s", [planka_id, me["id"]])
            service.audit(conn, "admin", "user.link_planka", f"user:{me['id']}", planka_id, None)
    return out({"user_id": str(me["id"]), "planka_user_id": planka_id})


def cmd_unlink_planka_user(a: argparse.Namespace) -> int:
    """Take the Planka user away from an account: card moves and `/cc` comments of that Planka user act for nobody."""
    with tx(dsn()) as conn:
        me = conn.execute("select id, planka_user_id from engine.users where username = %s for update", [a.username]).fetchone()
        if me is None:
            print("no such Command Center user", file=sys.stderr)
            return 2
        if me["planka_user_id"] is not None:
            conn.execute("update engine.users set planka_user_id = %s where id = %s", [None, me["id"]])
            service.audit(conn, "admin", "user.unlink_planka", f"user:{me['id']}", str(me["planka_user_id"]), None)
    return out({"user_id": str(me["id"]), "planka_user_id": None})


def cmd_bootstrap_planka(a: argparse.Namespace) -> int:
    """Service user (projectOwner) + its API key (into the env file) + the webhook pointing at the Engine.

    projectOwner, not boardUser: the Engine creates the private project an owner approved (ADR-0022 §2.2 A-3) or an import
    asked for (ADR-0024 §2.1 step 3). In Planka that role creates and manages its own projects only; it is not an
    administrator and does not see other people's private projects."""
    pk = planka_admin()
    users = pk.req("GET", "/api/users")["items"]
    svc = next((u for u in users if u["username"] == SERVICE_USERNAME), None)
    if svc is None:
        svc = pk.req("POST", "/api/users", {"email": f"{SERVICE_USERNAME}@cc-test.invalid", "password": secrets.token_urlsafe(24) + "Aa1!",
                                            "name": "Command Center Engine", "username": SERVICE_USERNAME, "role": "projectOwner"})["item"]
    elif svc.get("role") == "boardUser":   # a stack bootstrapped before phase 2
        svc = pk.req("PATCH", f"/api/users/{svc['id']}", {"role": "projectOwner"})["item"]
    stored = os.environ.get("CC_PLANKA_SERVICE_API_KEY")
    if stored and not a.rotate:
        try:  # the env file outlives the volumes (PURGE=1): a key this Planka never issued must be replaced, not kept
            holder = Planka(planka_url(), api_key=stored).me()
        except PlankaError as e:
            if e.status not in (401, 403):
                raise
            stored = None
        else:
            # ...and so must a key Planka accepts for somebody else: the Engine would act as that user (an administrator,
            # say) while every record names the service user.
            if str(holder.get("id")) != str(svc["id"]):
                stored = None
    if not stored or a.rotate:
        key = pk.req("POST", f"/api/users/{svc['id']}/api-key")["included"]["apiKey"]
        set_env_key("CC_PLANKA_SERVICE_API_KEY", key)
    set_env_key("CC_PLANKA_SERVICE_USER_ID", str(svc["id"]))
    hooks = pk.req("GET", "/api/webhooks")["items"]
    if not any(h.get("name") == "cc-engine" for h in hooks):
        pk.req("POST", "/api/webhooks", {"name": "cc-engine", "url": a.webhook_url, "accessToken": os.environ["CC_WEBHOOK_TOKEN"]})
    return out({"service_user_id": str(svc["id"]), "webhook": "cc-engine"})


def cmd_bind_board(a: argparse.Namespace) -> int:
    try:
        mapping = json.loads(a.list_mapping)
    except ValueError:
        mapping = None
    required = {"backlog", "ready", "running", "review", "done"}
    if (not isinstance(mapping, dict) or set(mapping) not in (required, required | {"waiting"})
            or not all(isinstance(v, str) and re.fullmatch(r"\d{1,30}", v) for v in mapping.values())):
        print("list-mapping must map backlog/ready/running/review/done and optional waiting to Planka list ids", file=sys.stderr)
        return 2
    if "waiting" in mapping and mapping["waiting"] in {mapping[key] for key in required}:
        print("waiting must refer to a separate list", file=sys.stderr)
        return 2
    pk = planka_admin()
    board = pk.board(a.planka_board_id)
    board_lists = {lst["id"] for lst in board["included"]["lists"]}
    if not set(mapping.values()) <= board_lists:
        print("list-mapping refers to lists outside the board", file=sys.stderr)
        return 2
    svc_id = os.environ.get("CC_PLANKA_SERVICE_USER_ID")
    if not svc_id:
        print("run bootstrap-planka first", file=sys.stderr)
        return 2
    members = {m["userId"] for m in board["included"].get("boardMemberships", [])}
    if svc_id not in members:
        pk.req("POST", f"/api/boards/{a.planka_board_id}/board-memberships", {"userId": svc_id, "role": "editor"})
    with tx(dsn()) as conn:
        existing = conn.execute("select id, project_id from engine.board_bindings where board_id = %s", [a.planka_board_id]).fetchone()
        if existing:
            return out({"project_id": str(existing["project_id"]), "binding_id": str(existing["id"])})
        p = conn.execute("insert into engine.projects (name, planka_project_id) values (%s, %s) returning id",
                         [board["item"]["name"], board["item"]["projectId"]]).fetchone()
        p = must(p)
        users.apply_default_grants(conn, p["id"])
        b = conn.execute("insert into engine.board_bindings (project_id, board_id, list_mapping) values (%s, %s, %s) returning id",
                         [p["id"], a.planka_board_id, json.dumps(mapping)]).fetchone()
        b = must(b)
        service.audit(conn, "admin", "board.bind", f"board:{a.planka_board_id}", "ok", None)
    return out({"project_id": str(p["id"]), "binding_id": str(b["id"])})


WAITING_LIST_NAME = "等待處理"


def _add_waiting(project_id: UUID, list_id: str | None) -> dict[str, Any]:
    """Map the waiting list of one bound board. list_id None: reuse the board's 等待處理 list or create it between
    running and review. Raises ValueError with the operator-facing reason."""
    with tx(dsn()) as conn:
        binding = conn.execute("select board_id, list_mapping from engine.board_bindings where project_id = %s", [project_id]).fetchone()
    if binding is None:
        raise ValueError("project has no board binding")
    board_id = binding["board_id"]
    pk = planka_admin()
    lists = {lst["id"]: lst for lst in pk.board(board_id)["included"]["lists"]}
    created = False
    if list_id is None:
        mapped = binding["list_mapping"]
        list_id = mapped.get("waiting") if mapped.get("waiting") in lists else None
        if list_id is None:
            taken = {v for k, v in mapped.items() if k != "waiting"}
            same = sorted((lst for lst in lists.values() if lst.get("type") == "active" and lst["name"] == WAITING_LIST_NAME
                           and lst["id"] not in taken), key=lambda lst: int(lst["id"]))
            if same:
                list_id = same[0]["id"]
            else:
                lo, hi = (lists.get(mapped.get(k), {}).get("position") for k in ("running", "review"))
                position = (lo + hi) / 2 if lo is not None and hi is not None and lo < hi else max(
                    (lst.get("position") or 0 for lst in lists.values()), default=0) + 65536
                list_id = str(pk.create_list(board_id, WAITING_LIST_NAME, position)["id"])
                created = True
    elif list_id not in lists:
        raise ValueError("waiting list is outside the board")
    with tx(dsn()) as conn:
        current = conn.execute("""select list_mapping from engine.board_bindings
                                  where project_id = %s and board_id = %s for update""", [project_id, board_id]).fetchone()
        if current is None:
            raise ValueError("project board binding changed; retry the command")
        mapping = current["list_mapping"]
        if any(value == list_id for key, value in mapping.items() if key != "waiting"):
            raise ValueError("waiting must refer to a separate list")
        if mapping.get("waiting") != list_id:
            mapping["waiting"] = list_id
            conn.execute("update engine.board_bindings set list_mapping = %s where project_id = %s", [json.dumps(mapping), project_id])
            service.audit(conn, "admin", "board.add_waiting", f"board:{board_id}", "ok", None)
        waiting = [r["planka_card_id"] for r in conn.execute(
            """select planka_card_id from engine.tasks where project_id = %s and state = 'NEEDS_ATTENTION'
               and planka_card_id is not null and card_state is distinct from 'deleted'""", [project_id]).fetchall()]
    for card_id in waiting:  # move the cards that already wait now; reconcile would get there, but only on its next full pass
        try:
            if pk.card(card_id)["listId"] != list_id:
                pk.move_card(card_id, list_id)
        except PlankaError as e:
            if e.status != 404:
                raise
    return {"project_id": str(project_id), "list_id": list_id, "created": created}


def cmd_board_add_waiting(a: argparse.Namespace) -> int:
    if a.all:
        with tx(dsn()) as conn:
            todo = [r["project_id"] for r in conn.execute(
                "select project_id from engine.board_bindings where not (list_mapping ? 'waiting') order by project_id").fetchall()]
        done, made, failed = 0, 0, []
        for pid in todo:  # one board at a time: a board that is gone in Planka must not stop the rest
            try:
                made += _add_waiting(pid, None)["created"]
                done += 1
            except (ValueError, PlankaError) as e:
                failed.append({"project_id": str(pid), "error": str(e)[:200]})
        return out({"boards": len(todo), "mapped": done, "created": made, "failed": len(failed), "failures": failed[:20]})
    try:
        project_id = UUID(a.project_id)
    except ValueError:
        print("invalid --project-id", file=sys.stderr)
        return 2
    if a.list_id is not None and not re.fullmatch(r"\d{1,30}", a.list_id):
        print("invalid Planka --list-id", file=sys.stderr)
        return 2
    try:
        return out(_add_waiting(project_id, a.list_id))
    except ValueError as e:
        print(str(e), file=sys.stderr)
        return 2


def cmd_register_agent(a: argparse.Namespace) -> int:
    if not a.project_id and set(a.capability) != {"plan"}:
        print("--project-id required unless registering a plan-only agent", file=sys.stderr)
        return 2
    if a.unix_user not in UNIX_USERS:
        print(f"unix user must be one of the eight agent accounts: {sorted(UNIX_USERS)}", file=sys.stderr)
        return 2
    with tx(dsn()) as conn:
        known = {str(r["id"]) for r in conn.execute("select id from engine.projects where id = any(%s::uuid[])", [a.project_id]).fetchall()}
    if known != set(a.project_id):
        print("unknown --project-id", file=sys.stderr)
        return 2
    token = secrets.token_urlsafe(32)
    path = Path(a.token_out)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(token + "\n")
    path.chmod(0o600)
    with tx(dsn()) as conn:
        r = conn.execute("""insert into engine.agents (unix_user, provider, capabilities, token_hash, state, heartbeat_at)
                            values (%s, %s, %s, %s, 'idle', now()) returning id""",
                         [a.unix_user, a.provider, sorted(set(a.capability)), token_hash(token)]).fetchone()
        r = must(r)
        for pid in sorted(set(a.project_id)):
            conn.execute("insert into engine.agent_projects (agent_id, project_id) values (%s, %s)", [r["id"], pid])
        service.audit(conn, "admin", "agent.register", f"agent:{r['id']}", "ok", None)
    return out({"agent_id": str(r["id"])})


def cmd_agent_state(a: argparse.Namespace) -> int:
    with tx(dsn()) as conn:
        r = conn.execute("update engine.agents set state = %s where id = %s returning id", [a.state, a.agent_id]).fetchone()
    if r is None:
        print("agent not found", file=sys.stderr)
        return 2
    return out({"agent_id": a.agent_id, "state": a.state})


def _global_role(a: argparse.Namespace, add: bool) -> int:
    from cc_engine.domain.errors import ApiError

    if a.project_id:
        print(f"{a.role} is global: omit --project-id", file=sys.stderr)
        return 2
    try:
        with tx(dsn()) as conn:
            u = conn.execute("select id from engine.users where username=%s for update", [a.username]).fetchone()
            if not u:
                print("unknown user", file=sys.stderr)
                return 2
            changed = users.change_role(conn, u["id"], a.role, add, "admin", None)
    except ApiError as exc:
        print(exc.message, file=sys.stderr)
        return 2
    return out({"granted": True} if add else {"revoked": int(changed)})


def cmd_grant(a: argparse.Namespace) -> int:
    if a.role in users.GLOBAL_ROLES:
        return _global_role(a, True)
    if not a.project_id:
        print("--project-id is required for project roles", file=sys.stderr)
        return 2
    with tx(dsn()) as conn:
        u = conn.execute("select id from engine.users where username = %s", [a.username]).fetchone()
        p = conn.execute("select id from engine.projects where id = %s", [a.project_id]).fetchone()
        if not u or not p:
            print("unknown user or project", file=sys.stderr)
            return 2
        conn.execute("""insert into engine.project_grants (user_id, project_id, role) values (%s, %s, %s)
                        on conflict (user_id, project_id) do update set role = excluded.role""", [u["id"], p["id"], a.role])
        service.audit(conn, "admin", "project.grant", f"project:{a.project_id}", f"{a.username}:{a.role}", None)
    return out({"granted": True})


def cmd_revoke(a: argparse.Namespace) -> int:
    if a.role:
        return _global_role(a, False)
    if not a.project_id:
        print("provide --project-id or --role", file=sys.stderr)
        return 2
    with tx(dsn()) as conn:
        u = conn.execute("select id from engine.users where username = %s", [a.username]).fetchone()
        if not u:
            print("unknown user", file=sys.stderr)
            return 2
        n = conn.execute("delete from engine.project_grants where user_id = %s and project_id = %s", [u["id"], a.project_id]).rowcount
        service.audit(conn, "admin", "project.revoke", f"project:{a.project_id}", f"{a.username}:{n}", None)
    return out({"revoked": n})


def cmd_events_horizon(a: argparse.Namespace) -> int:
    """Event retention boundary (ADR-0012 §7): cursors older than min_seq get 410 cursor_expired. --advance moves it to the
    newest sequenced event (simulates retention in the isolated stack)."""
    with tx(dsn()) as conn:
        if a.advance:
            conn.execute("""update engine.event_horizon set min_seq = greatest(min_seq,
                              (select coalesce(max(stream_seq), 0) from engine.outbox)) where id = 1""")
            service.audit(conn, "admin", "events.horizon", "event_horizon", "advanced", None)
        h = must(conn.execute("select min_seq, (select coalesce(max(stream_seq), 0) from engine.outbox) max_seq from engine.event_horizon").fetchone())
    return out({"min_seq": int(h["min_seq"]), "max_seq": int(h["max_seq"])})


def cmd_clock(a: argparse.Namespace) -> int:
    """Injected Engine clock (ADR-0011 §2). Refused unless the running Engine enabled it (CC_TEST_CLOCK=1)."""
    with tx(dsn()) as conn:
        c = must(conn.execute("select enabled, offset_s from engine.test_clock where id = 1 for update").fetchone())
        if not c["enabled"]:
            print("injected clock is disabled (Engine not started with CC_TEST_CLOCK=1)", file=sys.stderr)
            return 3
        if a.action == "advance":
            if not 0 < a.seconds <= 86400:
                print("--seconds must be within 1..86400", file=sys.stderr)
                return 2
            c = must(conn.execute("update engine.test_clock set offset_s = offset_s + %s where id = 1 returning offset_s", [a.seconds]).fetchone())
            service.audit(conn, "admin", "clock.advance", "engine.test_clock", str(a.seconds), None)
        elif a.action == "reset":
            c = must(conn.execute("update engine.test_clock set offset_s = 0 where id = 1 returning offset_s").fetchone())
            # Times written under the advanced clock now lie in the future: an agent would look alive forever and a lease
            # would outlive its 60 s. Clamp them back to the reset clock (test stack only; ADR-0011 §2).
            conn.execute("update engine.agents set heartbeat_at = engine.now() where heartbeat_at > engine.now()")
            conn.execute("""update engine.leases set expires_at = engine.now() + make_interval(secs => %s)
                            where released_at is null and expires_at > engine.now() + make_interval(secs => %s)""",
                         [runner_gateway.LEASE_S, runner_gateway.LEASE_S])
            service.audit(conn, "admin", "clock.reset", "engine.test_clock", "0", None)
    return out({"offset_s": int(c["offset_s"])})


def cmd_project_limit(a: argparse.Namespace) -> int:
    if a.max_concurrency is not None and a.max_concurrency < 1:
        print("--max-concurrency must be >= 1 (omit for unlimited)", file=sys.stderr)
        return 2
    with tx(dsn()) as conn:
        r = conn.execute("update engine.projects set max_concurrency = %s where id = %s returning id", [a.max_concurrency, a.project_id]).fetchone()
        if r is None:
            print("unknown project", file=sys.stderr)
            return 2
        service.audit(conn, "admin", "project.limit", f"project:{a.project_id}", str(a.max_concurrency), None)
    return out({"project_id": a.project_id, "max_concurrency": a.max_concurrency})


def cmd_repo_bind(a: argparse.Namespace) -> int:
    """ADR-0013 §1 / ADR-0018 §4 / ADR-0019: bind the project to `local` (the Engine's own bare repo) or `gitlab` (a repo target;
    the Engine's gitlab worker creates its mirror). Only while no task of the project has started. `--target` names the repo
    target (id); without it the env-bootstrapped `sandbox` target is used."""
    from cc_engine.domain import repos
    from cc_engine.domain.errors import ApiError

    with tx(dsn()) as conn:
        target = a.target
        if a.kind == "gitlab" and not target:
            target = repos.bootstrap_from_env(conn) or repos.sandbox_target(conn)
            if target is None:
                print("no repo target: pass --target or configure the sandbox GitLab", file=sys.stderr)
                return 2
        try:
            res = repos.bind(conn, a.project_id, a.kind, target, "admin", None, require_check=False)
        except ApiError as e:
            print(e.message, file=sys.stderr)
            return 2
    return out(res)


def cmd_import_run(a: argparse.Namespace) -> int:
    from cc_engine.evidence.importer import import_run

    try:
        run_id = import_run(dsn(), Path(a.run_dir), a.project_id, a.task_id)
    except ValueError as e:
        print(f"import refused: {e}", file=sys.stderr)
        return 3
    return out({"run_id": run_id})


def cmd_import_catalog(a: argparse.Namespace) -> int:
    from cc_engine.domain import testcenter

    try:
        with tx(dsn()) as conn:
            res = testcenter.import_catalog(conn, Path(a.catalog).read_bytes(), Path(a.registry).read_bytes())
    except ValueError as e:
        print(f"catalog refused: {e}", file=sys.stderr)
        return 3
    return out(res)


def cmd_retention_cleanup(a: argparse.Namespace) -> int:
    from datetime import UTC, datetime

    from cc_engine.domain import testcenter
    from cc_engine.evidence.importer import store_root

    now = datetime.fromisoformat(a.now.replace("Z", "+00:00")) if a.now else datetime.now(UTC)
    with tx(dsn()) as conn:
        return out(testcenter.retention_cleanup(conn, store_root(), now, "admin:retention-cleanup", a.project_id))


def cmd_set_evidence_quota(a: argparse.Namespace) -> int:
    with tx(dsn()) as conn:
        n = conn.execute("update engine.projects set evidence_quota_bytes = %s where id = %s", [a.bytes, a.project_id]).rowcount
        conn.execute("insert into engine.audit (actor, action, object, result) values (%s,%s,%s,%s)",
                     ["admin:set-evidence-quota", "evidence.quota", f"project:{a.project_id}", str(a.bytes)])
    return out({"project_id": a.project_id, "updated": n, "evidence_quota_bytes": a.bytes})


def cmd_evidence_hold(a: argparse.Namespace) -> int:
    from cc_engine.domain import testcenter

    with tx(dsn()) as conn:
        return out({"run_id": a.run_id, "items": testcenter.set_hold(conn, a.run_id, not a.release, "admin:evidence-hold"), "hold": not a.release})


def cmd_rerun_claim(a: argparse.Namespace) -> int:
    """Verification worker (ADR-0016 §5): take the oldest queued rerun; prints {} when there is none."""
    with tx(dsn()) as conn:
        j = conn.execute("""update engine.rerun_jobs set state = 'running', updated_at = now() where id = (
                              select id from engine.rerun_jobs where state = 'queued' order by created_at limit 1 for update skip locked)
                            returning *""").fetchone()
        if not j:
            return out({})
        modes = {r["case_id"]: r["mode"] for r in conn.execute("select case_id, mode from engine.test_cases where case_id = any(%s)",
                                                                [list(j["case_ids"])]).fetchall()}
        return out({"id": str(j["id"]), "project_id": str(j["project_id"]), "commit_sha": j["commit_sha"], "env": j["env"],
                    "case_ids": list(j["case_ids"]), "modes": modes})


def cmd_rerun_finish(a: argparse.Namespace) -> int:
    with tx(dsn()) as conn:
        n = conn.execute("""update engine.rerun_jobs set state = %s, detail = %s, result_run_id = %s, updated_at = now()
                            where id = %s and state = 'running'""", [a.state, (a.detail or "")[:500], a.run_id, a.id]).rowcount
        conn.execute("insert into engine.audit (actor, action, object, result) values (%s,%s,%s,%s)",
                     ["worker:rerun", f"rerun.{a.state}", f"run:{a.id}", (a.detail or "")[:200]])
    return out({"id": a.id, "updated": n})


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="cc_engine.admin")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("migrate").set_defaults(fn=cmd_migrate)
    s = sub.add_parser("ensure-user")
    s.add_argument("--username", required=True)
    s.add_argument("--password-env", required=True, help="name of the env var holding the password (never argv)")
    s.set_defaults(fn=cmd_ensure_user)
    s = sub.add_parser("bootstrap-planka")
    s.add_argument("--webhook-url", required=True)
    s.add_argument("--rotate", action="store_true")
    s.set_defaults(fn=cmd_bootstrap_planka)
    s = sub.add_parser("disable-user")
    s.add_argument("--username", required=True)
    s.set_defaults(fn=cmd_disable_user)
    s = sub.add_parser("link-planka-user")
    s.add_argument("--username", required=True)
    s.add_argument("--planka-identifier", required=True, help="Planka email or username")
    s.set_defaults(fn=cmd_link_planka_user)
    s = sub.add_parser("unlink-planka-user")
    s.add_argument("--username", required=True)
    s.set_defaults(fn=cmd_unlink_planka_user)
    s = sub.add_parser("bind-board")
    s.add_argument("--planka-board-id", required=True)
    s.add_argument("--list-mapping", required=True)
    s.set_defaults(fn=cmd_bind_board)
    s = sub.add_parser("board-add-waiting")
    target = s.add_mutually_exclusive_group(required=True)
    target.add_argument("--project-id")
    target.add_argument("--all", action="store_true", help="every bound board that has no waiting list yet (creates 等待處理)")
    how = s.add_mutually_exclusive_group()
    how.add_argument("--list-id", help="an existing list of the board")
    how.add_argument("--create", action="store_true", help="reuse the board's 等待處理 list or create it")
    s.set_defaults(fn=cmd_board_add_waiting)
    s = sub.add_parser("register-agent")
    s.add_argument("--unix-user", required=True)
    s.add_argument("--provider", required=True, choices=("claude", "codex"))
    s.add_argument("--capability", required=True, action="append")
    s.add_argument("--project-id", default=[], action="append", help="allowed project (repeatable); optional for plan-only agents")
    s.add_argument("--token-out", required=True)
    s.set_defaults(fn=cmd_register_agent)
    s = sub.add_parser("agent-state")
    s.add_argument("--agent-id", required=True)
    s.add_argument("--state", required=True, choices=("idle", "offline", "draining", "disabled", "quarantined", "auth_required"))
    s.set_defaults(fn=cmd_agent_state)
    s = sub.add_parser("grant")
    s.add_argument("--username", required=True)
    s.add_argument("--project-id")
    s.add_argument("--role", required=True, choices=("owner", "operator", "viewer", *users.GLOBAL_ROLES))
    s.set_defaults(fn=cmd_grant)
    s = sub.add_parser("revoke")
    s.add_argument("--username", required=True)
    s.add_argument("--project-id")
    s.add_argument("--role", choices=users.GLOBAL_ROLES)
    s.set_defaults(fn=cmd_revoke)
    s = sub.add_parser("events-horizon")
    s.add_argument("--advance", action="store_true")
    s.set_defaults(fn=cmd_events_horizon)
    s = sub.add_parser("clock")
    s.add_argument("action", choices=("advance", "reset", "show"))
    s.add_argument("--seconds", type=int, default=0)
    s.set_defaults(fn=cmd_clock)
    s = sub.add_parser("project-limit")
    s.add_argument("--project-id", required=True)
    s.add_argument("--max-concurrency", type=int)
    s.set_defaults(fn=cmd_project_limit)
    s = sub.add_parser("repo-bind")
    s.add_argument("--project-id", required=True)
    s.add_argument("--kind", choices=["local", "gitlab"], default="local")   # ADR-0018: gitlab = a GitLab repo target
    s.add_argument("--target")   # ADR-0019: repo target id (default: the env-bootstrapped sandbox target)
    s.set_defaults(fn=cmd_repo_bind)
    s = sub.add_parser("import-run")
    s.add_argument("--run-dir", required=True)
    s.add_argument("--project-id", required=True)
    s.add_argument("--task-id")
    s.set_defaults(fn=cmd_import_run)
    s = sub.add_parser("import-catalog")  # ADR-0016 §1: Git-versioned catalog + registry -> engine.test_cases
    s.add_argument("--catalog", required=True)
    s.add_argument("--registry", required=True)
    s.set_defaults(fn=cmd_import_catalog)
    s = sub.add_parser("retention-cleanup")  # ADR-0016 §8
    s.add_argument("--now", help="ISO time (test clock); default: now")
    s.add_argument("--project-id", help="only evidence of runs linked to this project")
    s.set_defaults(fn=cmd_retention_cleanup)
    s = sub.add_parser("rerun-claim")
    s.set_defaults(fn=cmd_rerun_claim)
    s = sub.add_parser("rerun-finish")
    s.add_argument("--id", required=True)
    s.add_argument("--state", required=True, choices=("done", "failed"))
    s.add_argument("--run-id")
    s.add_argument("--detail")
    s.set_defaults(fn=cmd_rerun_finish)
    s = sub.add_parser("set-evidence-quota")  # ADR-0016 §7
    s.add_argument("--project-id", required=True)
    s.add_argument("--bytes", required=True, type=int)
    s.set_defaults(fn=cmd_set_evidence_quota)
    s = sub.add_parser("evidence-hold")  # legal/release hold: never deleted by retention
    s.add_argument("--run-id", required=True)
    s.add_argument("--release", action="store_true")
    s.set_defaults(fn=cmd_evidence_hold)
    a = ap.parse_args(argv)
    rc: int = a.fn(a)
    return rc


if __name__ == "__main__":
    sys.exit(main())
