"""Seams onto the isolated S1 stack: engine API, admin CLI, Planka API, webhook replay (ADR-0010 §2-§4)."""
from __future__ import annotations

import json
import subprocess
import uuid
from pathlib import Path
from typing import Any

from cc_testkit import env as envmod
from cc_testkit.http import Client, Resp

ROOT = envmod.CC_ROOT


def run_script(name: str, *args: str, timeout: int = 120) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["bash", str(ROOT / "scripts" / name), *args], capture_output=True, text=True, timeout=timeout,
                          check=False, cwd=ROOT)


def admin(*args: str) -> dict[str, Any]:
    p = run_script("engine-admin.sh", *args)
    assert p.returncode == 0, f"engine-admin {args[0]} failed rc={p.returncode}: {p.stderr[-800:]}"
    out: dict[str, Any] = json.loads(p.stdout.strip().splitlines()[-1])
    return out


def planka_admin(env: dict[str, str]) -> Client:
    """Admin API client for the stack described by `env` (any stage). Token shared with the TS kit via
    .state/<stack>.planka-admin-token (0600), validated before use: Planka 2.3.1 allows only 10 logins per
    identifier per 60 s (AUTH_RATE_LIMIT_*), which cumulative regressions would otherwise trip."""
    url = env.get("CC_PLANKA_URL") or f"http://127.0.0.1:{env['CC_PLANKA_PORT']}"
    cache = ROOT / ".state" / f"{env['CC_STACK_NAME']}.planka-admin-token"
    if cache.exists():
        cached = Client(url, bearer=cache.read_text().strip())
        if cached.get("/api/users/me").status == 200:
            return cached
    c = Client(url)
    r = c.post("/api/access-tokens", {"emailOrUsername": env["CC_ADMIN_EMAIL"], "password": env["CC_ADMIN_PASSWORD"]})
    if r.status == 403 and isinstance(r.body, dict) and "pendingToken" in r.body:
        terms = c.get("/api/terms").body or {}
        r = c.post("/api/access-tokens/accept-terms", {"pendingToken": r.body["pendingToken"], "signature": (terms.get("item") or {}).get("signature")})
    assert r.status == 200, f"planka login HTTP {r.status}"
    cache.touch(mode=0o600)
    cache.write_text(r.body["item"])
    return Client(url, bearer=r.body["item"])


def seed_card_with_attachment(pk: Client, label: str, payload: bytes) -> dict[str, str]:
    """Project/board/list/card plus one file attachment through the real Planka API (multipart upload)."""
    proj = pk.post("/api/projects", {"type": "private", "name": f"{label} 專案"}).body["item"]
    board = pk.post(f"/api/projects/{proj['id']}/boards", {"name": f"{label} 看板", "position": 65536}).body["item"]
    lst = pk.post(f"/api/boards/{board['id']}/lists", {"type": "active", "name": f"{label} 清單", "position": 65536}).body["item"]
    card = pk.post(f"/api/lists/{lst['id']}/cards", {"type": "project", "name": f"{label} 卡片", "position": 65536}).body["item"]
    boundary = f"----cc{uuid.uuid4().hex}"
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"type\"\r\n\r\nfile\r\n"
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"name\"\r\n\r\n{label}.txt\r\n"
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{label}.txt\"\r\n"
            f"Content-Type: text/plain\r\n\r\n").encode() + payload + f"\r\n--{boundary}--\r\n".encode()
    r = pk.req("POST", f"/api/cards/{card['id']}/attachments", raw=body, headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    assert r.status == 200, f"attachment upload HTTP {r.status} {r.body}"
    return {"project_id": proj["id"], "card_id": card["id"], "attachment_id": r.body["item"]["id"]}


def idem() -> str:
    return f"test-{uuid.uuid4()}"


class Stack:
    def __init__(self) -> None:
        self.env = envmod.load()
        self.engine_url = self.env["CC_ENGINE_URL"]
        self.planka_url = self.env["CC_PLANKA_URL"]

    # ---- Engine (human session)
    def engine_as(self, user: str = "operator") -> Client:
        c = Client(self.engine_url)
        u, p = self.env[f"CC_{user.upper()}_USERNAME"], self.env[f"CC_{user.upper()}_PASSWORD"]
        r = c.post("/api/v1/auth/login", {"username": u, "password": p})
        assert r.status == 200, f"engine login as {user}: HTTP {r.status} {r.body}"
        return c

    def runner(self, token_file: Path) -> Client:
        return Client(self.engine_url, bearer=token_file.read_text().strip())

    # ---- Planka (admin via API, for fixtures)
    def planka(self) -> Client:
        return planka_admin(self.env)

    def seed_board(self, label: str) -> dict[str, Any]:
        """Planka project/board with the five mapped lists, bound to an Engine project via the admin seam."""
        pk = self.planka()
        proj = pk.post("/api/projects", {"type": "private", "name": f"{label} 專案"}).body["item"]
        board = pk.post(f"/api/projects/{proj['id']}/boards", {"name": f"{label} 看板", "position": 65536}).body["item"]
        names = ["backlog", "ready", "running", "review", "done"]
        lists = {n: pk.post(f"/api/boards/{board['id']}/lists", {"type": "active", "name": n.capitalize(), "position": 65536 * (i + 1)}).body["item"]["id"]
                 for i, n in enumerate(names)}
        bound = admin("bind-board", "--planka-board-id", board["id"], "--list-mapping", json.dumps(lists))
        admin("grant", "--username", self.env["CC_OPERATOR_USERNAME"], "--project-id", bound["project_id"], "--role", "operator")
        return {"planka_project": proj, "board": board, "lists": lists, **bound}

    def webhook(self, body: bytes, token: str | None = None) -> Resp:
        c = Client(self.engine_url, bearer=token if token is not None else self.env["CC_WEBHOOK_TOKEN"])
        return c.req("POST", "/api/v1/integrations/planka/webhook", raw=body)

    # ---- Task lifecycle through the public API (ADR-0010 §3)
    def approved_task(self, op: Client, project_id: str, title: str, capability: str = "dev") -> dict[str, Any]:
        r = op.post(f"/api/v1/projects/{project_id}/tasks", {"title": title, "capability": capability, "acceptance_policy": "s1-default"},
                    headers={"Idempotency-Key": idem()})
        assert r.status == 201, f"create task HTTP {r.status} {r.body}"
        t = r.body
        r = op.post(f"/api/v1/tasks/{t['id']}/commands", {"command": "submit", "expected_version": t["version"]}, headers={"Idempotency-Key": idem()})
        assert r.status == 200, f"submit HTTP {r.status} {r.body}"
        t = op.get(f"/api/v1/tasks/{t['id']}").body
        appr = op.get(f"/api/v1/approvals/{t['approval_id']}").body
        r = op.post(f"/api/v1/approvals/{t['approval_id']}/decision",
                    {"decision": "approve", "digest": appr["digest"], "expected_version": appr["version"]}, headers={"Idempotency-Key": idem()})
        assert r.status == 200, f"approve HTTP {r.status} {r.body}"
        t = op.get(f"/api/v1/tasks/{t['id']}").body
        assert t["state"] == "HOLD", f"approved task should be HOLD (ADR-0010 §3), got {t['state']}"
        return dict(t)
