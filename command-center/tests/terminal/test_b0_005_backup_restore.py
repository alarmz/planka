"""B0-005 備份恢復 baseline (FR-B0-005, W8, terminal).
Given 隔離 DB 有 seeded 卡片及附件; When 備份、復原到新 DB/volume，啟動應用; Then 資料計數及 hash 一致；恢復環境預設禁止派工。"""
import os
import tempfile
import urllib.request
import uuid
from pathlib import Path

from cc_testkit import env as envmod
from cc_testkit.stack import planka_admin, seed_card_with_attachment
from conftest import ROOT, run

RESTORE_STACK, RESTORE_PORT = "ccs0r", "47101"


def _fp(stack: str) -> dict[str, str]:
    p = run(["bash", "scripts/stack-fingerprint.sh", stack])
    assert p.returncode == 0, p.stderr
    return dict(line.split(" ", 1) for line in p.stdout.strip().splitlines())


def test_B0_005_backup_restore_roundtrip(record):
    c = "B0-005"
    # Seed our own card + attachment: never depend on data left behind by other tests (cumulative S1 runs use a fresh stack).
    stage_env = envmod.load(os.environ.get("CC_STAGE", "S0"))
    seeded = seed_card_with_attachment(planka_admin(stage_env), f"B0-005-{uuid.uuid4().hex[:6]}", b"B0-005 backup payload\n" * 64)
    assert record(c, "seeded card with attachment via Planka API", bool(seeded["attachment_id"]), seeded)
    src = _fp(os.environ.get("CC_STACK_NAME", "ccs0"))
    assert record(c, "source has seeded cards and attachments", int(src["count.card"]) > 0 and int(src["count.attachment"]) > 0, src)
    assert record(c, "attachment volume has files (digest not vacuous)", int(src["count.files"]) > 0, src["count.files"])
    with tempfile.TemporaryDirectory(dir=ROOT / ".state") as tmp:
        b = run(["bash", "scripts/backup.sh", tmp])
        assert record(c, "backup exit 0", b.returncode == 0, b.stderr[-2000:])
        assert record(c, "backup has checksums", (Path(tmp) / "SHA256SUMS").is_file())
        try:
            r = run(["bash", "scripts/restore.sh", tmp, RESTORE_STACK, RESTORE_PORT], timeout=600)
            assert record(c, "restore exit 0", r.returncode == 0, (r.stdout + r.stderr)[-3000:])
            dst = _fp(RESTORE_STACK)
            assert record(c, "counts and hashes identical", dst == src, {"src": src, "dst": dst})
            with urllib.request.urlopen(f"http://127.0.0.1:{RESTORE_PORT}/", timeout=10) as resp:  # noqa: S310 - loopback test stack
                assert record(c, "restored app serves HTTP 200", resp.status == 200)
            env = (ROOT / ".state" / f"{RESTORE_STACK}.env").read_text()
            assert record(c, "restored env quarantined (dispatch disabled)", "CC_DISPATCH_ENABLED=false" in env)
            ps = run(["docker", "ps", "--filter", f"label=com.docker.compose.project={RESTORE_STACK}", "--format", "{{.Names}}"])
            names = sorted(ps.stdout.split())
            assert record(c, "no engine/runner/scheduler started in restored env", names == [f"{RESTORE_STACK}-planka-1", f"{RESTORE_STACK}-postgres-1"], names)
        finally:
            env = {**os.environ, "CC_STACK_NAME": RESTORE_STACK, "CC_PLANKA_PORT": RESTORE_PORT, "CC_STATE_DIR": str(ROOT / ".state"), "PURGE": "1"}
            d = run(["bash", "-c", f'. scripts/lib.sh; ENV_FILE=.state/{RESTORE_STACK}.env; dc down -v'], env=env)
            assert record(c, "restored stack torn down", d.returncode == 0, d.stderr[-500:])
            # planka-data is created by restore.sh (not compose), so `down -v` leaves it: remove it explicitly and prove it is gone
            run(["docker", "volume", "rm", f"{RESTORE_STACK}_planka-data"])
            left = run(["docker", "volume", "ls", "-q", "--filter", f"name=^{RESTORE_STACK}_"]).stdout.split()
            assert record(c, "no restore volumes left behind", left == [], left)
