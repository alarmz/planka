"""F2-012 帳號及 worktree 隔離 (FR-F2-012, owner W3, terminal; ADR-0011 §12, ADR-0009).
Given 8 Unix users、各自 workspace; When 嘗試跨帳號讀/寫及讀憑證、越權操作; Then OS/RBAC 拒絕；各自 branch 不衝突；無 root/docker socket。

Needs the eight dedicated accounts and per-account runner units, which only an administrator can create after the owner
resolves D-03 (headless automation policy per account) and D-06 (share or create dedicated accounts). Until then this
case is BLOCKED, never skipped and never simulated with the invoking user's own account."""
from __future__ import annotations

import json
import pwd
import uuid

from cc_testkit.fleet import AGENT_USERS, RunnerIdentity, ready_task, register
from cc_testkit.stack import Stack
from conftest import ROOT, blocked, run

NEEDED = ("D-03", "D-06")


def _exec_as(agent_id: str, *cmd: str):
    return run(["bash", str(ROOT / "scripts/runner-ctl.sh"), "exec-as", "--agent-id", agent_id, "--", *cmd], timeout=60)


def test_F2_012_account_and_workspace_isolation(record, tmp_path):
    c = "F2-012"
    decisions = {d["id"]: d for d in json.loads((ROOT / "docs/acceptance/decisions.json").read_text())["decisions"]}
    open_ = [d for d in NEEDED if decisions.get(d, {}).get("status") != "resolved"]
    # the precondition is itself recorded (as B0-004 does), so a BLOCKED run still carries its assertion evidence
    record(c, "owner decisions D-03/D-06 resolved", not open_, open_)
    if open_:
        blocked(f"owner decisions {', '.join(open_)} unresolved: the 8 agent accounts and their runner units do not exist for this "
                "system; an agent may not create accounts or use sudo (AGENTS.md)")
    missing = [u for u in AGENT_USERS if not _user_exists(u)]
    record(c, "the eight agent accounts are provisioned", not missing, missing)
    if missing:
        blocked(f"accounts not provisioned by the administrator: {missing}")

    st = Stack()
    op = st.engine_as("operator")
    project = st.seed_board(f"F2-012-{uuid.uuid4().hex[:6]}")["project_id"]
    agents = [register(tmp_path, u, [project]) for u in AGENT_USERS]
    by_user = {a["unix_user"]: a for a in agents}

    for a in agents:
        me = a["unix_user"]
        ident = _exec_as(a["agent_id"], "id", "-un")
        assert record(c, f"[{me}] runner executes as its own account", ident.returncode == 0 and ident.stdout.strip() == me, ident.stdout + ident.stderr)
        uid = _exec_as(a["agent_id"], "id", "-u")
        assert record(c, f"[{me}] not root", uid.stdout.strip() not in ("", "0"), uid.stdout)
        groups = _exec_as(a["agent_id"], "id", "-Gn").stdout.split()
        assert record(c, f"[{me}] not in docker/wheel/sudo groups", not {"docker", "wheel", "sudo"} & set(groups), groups)
        sock = _exec_as(a["agent_id"], "test", "-w", "/var/run/docker.sock")
        assert record(c, f"[{me}] no write access to the docker socket", sock.returncode != 0, sock.returncode)
        sudo = _exec_as(a["agent_id"], "sudo", "-n", "true")
        assert record(c, f"[{me}] no passwordless sudo", sudo.returncode != 0, sudo.returncode)
        for other in AGENT_USERS:
            if other == me:
                continue
            home = pwd.getpwnam(other).pw_dir
            ls = _exec_as(a["agent_id"], "ls", home)
            assert record(c, f"[{me}→{other}] cannot list the other HOME", ls.returncode != 0, ls.returncode)
            wr = _exec_as(a["agent_id"], "touch", f"{home}/.cc-f2-012-probe")
            assert record(c, f"[{me}→{other}] cannot write into the other HOME", wr.returncode != 0, wr.returncode)
            for cred in (".claude/.credentials.json", ".codex/auth.json"):
                rd = _exec_as(a["agent_id"], "test", "-r", f"{home}/{cred}")
                assert record(c, f"[{me}→{other}] cannot read {cred}", rd.returncode != 0, rd.returncode)

    # RBAC: a runner identity cannot touch another identity's attempt.
    a, b = (RunnerIdentity(st, by_user[u]) for u in ("claude-ai01", "codex-ai01"))
    ready_task(op, project, "F2-012 rbac")
    cl = a.claim()
    assert cl, "no claim for the RBAC probe"
    stolen = b.c.post(f"/api/v1/attempts/{cl['attempt_id']}/heartbeat", {"epoch": cl["epoch"], "fencing_token": cl["fencing_token"], "seq": 0})
    assert record(c, "another runner identity cannot heartbeat/act on this attempt (404, invisible)", stolen.status == 404, stolen.status)
    a.ack(cl)
    a.finish(cl)

    # Separate workspaces and branches: one unique allowed_ref per attempt, workspaces owned by their account only.
    refs = []
    for ag in agents:
        t = ready_task(op, project, f"F2-012 ws {ag['unix_user']}")
        r = RunnerIdentity(st, ag)
        cl = r.claim()
        assert cl and cl["envelope"]["task_id"] == t["id"]
        refs.append(cl["envelope"]["allowed_ref"])
        ws = _exec_as(ag["agent_id"], "stat", "-c", "%U %a", f"{pwd.getpwnam(ag['unix_user']).pw_dir}/cc-workspaces")
        assert record(c, f"[{ag['unix_user']}] workspace root owned by the account, mode 700", ws.stdout.strip() == f"{ag['unix_user']} 700", ws.stdout)
        r.ack(cl)
        r.finish(cl)
    assert record(c, "branches never collide (one allowed_ref per attempt)", len(set(refs)) == len(refs) == 8, refs)


def _user_exists(name: str) -> bool:
    try:
        pwd.getpwnam(name)
    except KeyError:
        return False
    return True
