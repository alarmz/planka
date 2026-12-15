"""Trial stack (ADR-0017): a long-lived prototype stack for hands-on use, apart from the acceptance stacks. It must never share
a name, port, env file, DB or evidence store with ccs0/ccs1, so test runs never wipe it and it never feeds acceptance evidence.
TDD RED: lib.sh does not know CC_STAGE=TRIAL before the GREEN phase."""
from __future__ import annotations

import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
VARS = ("CC_STACK_NAME", "CC_PLANKA_PORT", "CC_ENGINE_PORT", "CC_ENGINE_DB_PORT", "ENV_FILE", "COMPOSE_FILE", "CC_EVIDENCE_DIR")


def stack(stage: str, tmp: Path) -> dict[str, str]:
    script = f'. "{ROOT}/scripts/lib.sh"; guard_not_production; ' + "; ".join(f'echo "{v}=${{{v}:-}}"' for v in VARS)
    p = subprocess.run(["bash", "-c", script], env={"PATH": "/usr/bin:/bin", "CC_STAGE": stage, "CC_STATE_DIR": str(tmp)},
                       capture_output=True, text=True, check=True)
    return dict(line.split("=", 1) for line in p.stdout.splitlines())


def test_trial_stack_shares_nothing_with_the_acceptance_stacks(tmp_path: Path):
    t, s1, s0 = stack("TRIAL", tmp_path), stack("S1", tmp_path), stack("S0", tmp_path)
    assert t["CC_STACK_NAME"] == "ccs2"
    for other in (s1, s0):
        for v in ("CC_STACK_NAME", "CC_PLANKA_PORT", "ENV_FILE"):
            assert t[v] != other[v], v
    assert (t["CC_PLANKA_PORT"], t["CC_ENGINE_PORT"], t["CC_ENGINE_DB_PORT"]) == ("47120", "47220", "47221")
    assert t["ENV_FILE"] == f"{tmp_path}/trial.env" and t["COMPOSE_FILE"].endswith("deploy/s1/compose.yml")
    assert t["CC_EVIDENCE_DIR"] == f"{tmp_path}/evidence-trial"


def test_acceptance_stacks_are_unchanged(tmp_path: Path):
    s1 = stack("S5", tmp_path)
    assert (s1["CC_STACK_NAME"], s1["CC_PLANKA_PORT"], s1["CC_ENGINE_PORT"], s1["CC_ENGINE_DB_PORT"]) == ("ccs1", "47110", "47210", "47211")
    assert s1["ENV_FILE"] == f"{tmp_path}/s1.env" and s1["CC_EVIDENCE_DIR"] == f"{tmp_path}/evidence-s1"


def test_suites_refuse_the_trial_stack():
    p = subprocess.run(["bash", f"{ROOT}/scripts/run-suite.sh", "e2e"], env={"PATH": "/usr/bin:/bin", "STAGE": "TRIAL"},
                       capture_output=True, text=True, cwd=ROOT)
    assert p.returncode != 0 and "TRIAL" in (p.stderr + p.stdout)


def test_trial_builds_its_own_engine_image(tmp_path: Path):
    """Rebuilding the trial must never replace the image the acceptance stack (and run-suite's source check) uses."""
    script = f'. "{ROOT}/scripts/lib.sh"; echo "$CC_ENGINE_IMAGE"'
    img = {s: subprocess.run(["bash", "-c", script], env={"PATH": "/usr/bin:/bin", "CC_STAGE": s, "CC_STATE_DIR": str(tmp_path)},
                             capture_output=True, text=True, check=True).stdout.strip() for s in ("TRIAL", "S1")}
    assert img == {"TRIAL": "cc-engine:trial-local", "S1": "cc-engine:s1-local"}
    assert "${CC_ENGINE_IMAGE:-cc-engine:s1-local}" in (ROOT / "deploy" / "s1" / "compose.yml").read_text()
