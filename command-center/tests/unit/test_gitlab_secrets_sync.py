"""ADR-0019: dc() writes the sandbox GitLab secrets on every call. Two dc() calls at once (C1-003 runs two schedulers)
must both succeed and leave whole files: a fixed temp name made one mv fail with "cannot stat .token.tmp" (master f248ad17)."""
from __future__ import annotations

import os
import stat
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def test_concurrent_secret_syncs_all_succeed_and_leave_whole_files(tmp_path: Path):
    ca = tmp_path / "ca.pem"
    ca.write_text("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n")
    (tmp_path / "gitlab.env").write_text(
        f"CC_GITLAB_BROKER_TOKEN=broker-value\nCC_GITLAB_WEBHOOK_TOKEN=hook-value\nCC_GITLAB_CA_FILE={ca}\n")
    one = f'. "{ROOT}/scripts/lib.sh"; for i in $(seq 100); do sync_gitlab_secrets || exit 9; done'
    env = {"PATH": "/usr/bin:/bin", "CC_STAGE": "S1", "CC_STATE_DIR": str(tmp_path)}
    procs = [subprocess.Popen(["bash", "-c", one], env=env, stderr=subprocess.PIPE, text=True) for _ in range(64)]
    errs = [(p.wait(), p.stderr.read() if p.stderr else "") for p in procs]
    assert all(rc == 0 and not e for rc, e in errs), sorted({e[:300] for rc, e in errs if rc or e})
    d = tmp_path / "secrets" / "gitlab" / "sandbox"
    assert (d / "token").read_text() == "broker-value\n"
    assert (d / "webhook").read_text() == "hook-value\n"
    assert (d / "ca.crt").read_text() == ca.read_text()
    assert sorted(os.listdir(d)) == ["ca.crt", "token", "webhook"], "no temp files left behind"
    for f in ("token", "webhook", "ca.crt"):
        assert stat.S_IMODE((d / f).stat().st_mode) == 0o640, f
