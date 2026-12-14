"""S2 seams (ADR-0011): task options, injected clock, acting as a runner identity, partition. Public interfaces only."""
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

from cc_testkit.http import Client
from cc_testkit.stack import Stack, admin, idem, run_script

AGENT_USERS = ("claude-ai01", "claude-ai02", "claude-mis", "claude-alarmchang", "codex-ai01", "codex-ai02", "codex-mis", "codex-alarmchang")


def provider_of(unix_user: str) -> str:
    return "codex" if unix_user.startswith("codex") else "claude"


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def held_task(op: Client, project_id: str, title: str, **opts: Any) -> dict[str, Any]:
    """create → submit → approve (HOLD), with S2 task options (priority, capability, pinned_agent, retry_budget, deadlines)."""
    body = {"title": title, "capability": opts.pop("capability", "dev"), "acceptance_policy": "s1-default", **opts}
    r = op.post(f"/api/v1/projects/{project_id}/tasks", body, headers={"Idempotency-Key": idem()})
    assert r.status == 201, f"create task HTTP {r.status} {r.body}"
    t = r.body
    r = op.post(f"/api/v1/tasks/{t['id']}/commands", {"command": "submit", "expected_version": t["version"]}, headers={"Idempotency-Key": idem()})
    assert r.status == 200, f"submit HTTP {r.status} {r.body}"
    t = op.get(f"/api/v1/tasks/{t['id']}").body
    approve_as_owner(project_id, t["approval_id"])
    out: dict[str, Any] = op.get(f"/api/v1/tasks/{t['id']}").body
    assert out["state"] == "HOLD", out
    return out


def approve_as_owner(project_id: str, approval_id: str) -> None:
    """SPEC §3.1 four-eyes (internal review S2): the Project Owner approves, never the task's author."""
    from cc_testkit.stack import Stack, admin
    st = Stack()
    admin("grant", "--username", st.env["CC_OWNER_USERNAME"], "--project-id", project_id, "--role", "owner")
    owner = st.engine_as("owner")
    appr = owner.get(f"/api/v1/approvals/{approval_id}").body
    r = owner.post(f"/api/v1/approvals/{approval_id}/decision", {"decision": "approve", "digest": appr["digest"], "expected_version": appr["version"]},
                   headers={"Idempotency-Key": idem()})
    assert r.status == 200, f"owner approve HTTP {r.status} {r.body}"


def command(op: Client, task_id: str, cmd: str, **extra: Any) -> Any:
    cur = op.get(f"/api/v1/tasks/{task_id}").body
    return op.post(f"/api/v1/tasks/{task_id}/commands", {"command": cmd, "expected_version": cur["version"], **extra},
                   headers={"Idempotency-Key": idem()})


def ready_task(op: Client, project_id: str, title: str, **opts: Any) -> dict[str, Any]:
    t = held_task(op, project_id, title, **opts)
    r = command(op, t["id"], "ready")
    assert r.status == 200, f"ready HTTP {r.status} {r.body}"
    out: dict[str, Any] = op.get(f"/api/v1/tasks/{t['id']}").body
    return out


def register(tmp: Path, unix_user: str, project_ids: list[str], capabilities: tuple[str, ...] = ("dev",)) -> dict[str, Any]:
    token = tmp / f"{unix_user}-{time.time_ns()}.token"
    args = ["register-agent", "--unix-user", unix_user, "--provider", provider_of(unix_user), "--token-out", str(token)]
    for c in capabilities:
        args += ["--capability", c]
    for p in project_ids:
        args += ["--project-id", p]
    out = admin(*args)
    return {"agent_id": out["agent_id"], "token_file": token, "unix_user": unix_user}


class RunnerIdentity:
    """The test acting as a registered runner over the real runner API (like C1-003)."""

    def __init__(self, st: Stack, agent: dict[str, Any]) -> None:
        self.agent = agent
        self.c = st.runner(agent["token_file"])

    def claim(self) -> dict[str, Any] | None:
        r = self.c.post("/api/v1/runner/claim", {"agent_id": self.agent["agent_id"]})
        assert r.status in (200, 204), f"claim HTTP {r.status} {r.body}"
        return r.body if r.status == 200 else None

    def ack(self, cl: dict[str, Any]) -> None:
        ev = {"attempt_id": cl["attempt_id"], "epoch": cl["epoch"], "seq": 0, "kind": "started", "at": now_iso()}
        r = self.c.post(f"/api/v1/attempts/{cl['attempt_id']}/events", {"events": [ev], "fencing_token": cl["fencing_token"]})
        assert r.status == 202, f"ACK HTTP {r.status} {r.body}"

    def finish(self, cl: dict[str, Any], exit_code: int = 0) -> Any:
        return self.c.post(f"/api/v1/attempts/{cl['attempt_id']}/finish",
                           {"epoch": cl["epoch"], "fencing_token": cl["fencing_token"], "exit_code": exit_code, "head_sha": None},
                           headers={"Idempotency-Key": idem()})


def clock_advance(seconds: int) -> int:
    return int(admin("clock", "advance", "--seconds", str(seconds))["offset_s"])


def clock_reset() -> None:
    admin("clock", "reset")


def runner_ctl(*args: str, timeout: int = 90) -> dict[str, Any]:
    p = run_script("runner-ctl.sh", *args, timeout=timeout)
    assert p.returncode == 0, f"runner-ctl {args[0]} rc={p.returncode}: {p.stderr[-600:]}"
    lines = p.stdout.strip().splitlines()
    out: dict[str, Any] = json.loads(lines[-1]) if lines else {}
    return out


def pid_alive(pid: int) -> bool:
    try:
        stat = Path(f"/proc/{pid}/stat").read_text()
    except OSError:
        return False
    return stat[stat.rindex(")") + 2] != "Z"


def pg_members(pgid: int) -> list[int]:
    out = []
    for d in Path("/proc").iterdir():
        if not d.name.isdigit():
            continue
        try:
            stat = (d / "stat").read_text()
        except OSError:
            continue
        f = stat[stat.rindex(")") + 2:].split()
        if int(f[2]) == pgid and f[0] != "Z":
            out.append(int(d.name))
    return out


def advance_clock_steps(total_s: int, step_s: int = 20, pause_s: float = 6.0) -> int:
    """Steps ≤ 20 s with a pause > the 5 s heartbeat between them, so live agents stay fresh (ADR-0011 §2)."""
    off, left = 0, total_s
    while left > 0:
        off = clock_advance(min(step_s, left))
        left -= step_s
        if left > 0:
            time.sleep(pause_s)
    return off
