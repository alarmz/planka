"""cc-evidence CLI: collect | verify | gate. Exit codes: gate GO=0, NO-GO=1, BLOCKED=2."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import secrets
import subprocess  # noqa: S404
import sys
from datetime import UTC, datetime
from pathlib import Path

from . import collect, gate, verify

CC_ROOT = Path(__file__).resolve().parents[2]
REPO = CC_ROOT.parent
SPEC_DIR = REPO / "docs" / "Planka_AI_Command_Center_Spec_v1.0"
CATALOG = SPEC_DIR / "acceptance-cases.json"
REGISTRY = CC_ROOT / "tests" / "registry.json"
ARTIFACTS = CC_ROOT / "artifacts" / "command-center"
KEY_FILE = CC_ROOT / ".state" / "verifier.key"


def _git(*args: str) -> str:
    return subprocess.run(["git", "-C", str(REPO), *args], capture_output=True, text=True, check=True).stdout.strip()  # noqa: S603,S607


def spec_digest() -> str:
    h = hashlib.sha256()
    for name in ("SPEC.md", "AGENTS.md", "ACCEPTANCE.md", "acceptance-cases.json"):
        h.update((SPEC_DIR / name).read_bytes())
    return h.hexdigest()


def verifier_key() -> bytes:
    if not KEY_FILE.exists():
        KEY_FILE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(KEY_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(secrets.token_hex(32))
    return bytes.fromhex(KEY_FILE.read_text().strip())


def catalog() -> list[dict]:  # type: ignore[type-arg]
    return list(json.loads(CATALOG.read_text())["cases"])


def registry() -> dict[str, str]:
    return {e["case_id"]: e["executable_path"] for e in json.loads(REGISTRY.read_text())["entries"]}


def required_tests() -> dict[str, list[str]]:
    return {e["case_id"]: list(e["test_nodes"]) for e in json.loads(REGISTRY.read_text())["entries"]}


def load_approvals() -> dict[str, bool]:
    """Owner approvals; only a literal JSON true counts ("false", 1, "yes" do not)."""
    f = CC_ROOT / "docs" / "acceptance" / "approvals.json"
    data = json.loads(f.read_text()) if f.exists() else {}
    return {k: isinstance(v, dict) and v.get("approved") is True for k, v in data.items()}


SUITE_GLOBS = {"terminal": ("tests/terminal", "test_*.py"), "e2e": ("tests/e2e", "*.spec.ts")}


def select_tests(stage: str, suite: str, profile: str = "fake") -> list[str]:
    """Cumulative stage regression: files named after a case of this or an earlier stage (SPEC §8).
    The negative-control project is excluded here; it has its own suite/bucket. One profile per run (ADR-0018): the gate
    checks the run's profile per case, so sandbox cases run in their own run."""
    upto = set(gate.STAGES[: gate.STAGES.index(stage) + 1])
    ids = {c["case_id"].lower().replace("-", "_") for c in catalog() if c["stage"] in upto and c.get("profile", "fake") == profile}
    base, pattern = SUITE_GLOBS[suite]
    out = []
    for f in sorted((CC_ROOT / base).rglob(pattern)):
        rel = f.relative_to(CC_ROOT).as_posix()
        if "negative-control" in rel:
            continue
        key = f.name.lower().replace("-", "_")
        if any(key.startswith(f"test_{i}_") or key.startswith(f"{i}.") or key.startswith(f"{i}_") for i in ids):
            out.append(rel)
    return out


def cmd_select(a: argparse.Namespace) -> int:
    files = select_tests(a.stage, a.suite, a.profile)
    if not files:
        print(f"no {a.suite} tests for stage {a.stage}", file=sys.stderr)
        return 4
    print("\n".join(files))
    return 0


def cmd_collect(a: argparse.Namespace) -> int:
    run_dir = Path(a.run_dir)
    sha = a.candidate or _git("rev-parse", "HEAD")
    m = collect.build_manifest(
        run_dir, run_id=run_dir.name, key=verifier_key(), expected_case_ids=[c for c in a.expected.split(",") if c],
        terminal_case_override=a.case_override, runner_exit=a.runner_exit, project_id="command-center", stage=a.stage, profile=a.profile,
        spec_digest=spec_digest(), commit_sha=sha, candidate_sha=sha, target_sha=None, env_digest=a.env_digest,
        runner_identity=os.environ.get("USER", "unknown"), verifier_identity="cc-verifier-s0 (same identity; ADR-0006)",
        command_ref=a.command_ref, started_at=a.started_at, finished_at=a.finished_at)
    errs = verify.verify_run(run_dir, verifier_key(), {r["case_id"]: ("terminal" if a.case_override or a.terminal else "ui") for r in m["results"]})
    summary = {"run_id": m["run_id"], "verdict": m["verdict"], "results": {r["case_id"]: r["status"] for r in m["results"]}, "evidence_errors": errs}
    (run_dir / "summary.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False))
    print(json.dumps(summary, ensure_ascii=False))
    return 0


def cmd_verify(a: argparse.Namespace) -> int:
    errs = verify.verify_run(Path(a.run_dir), verifier_key())
    print(json.dumps({"run_dir": a.run_dir, "errors": errs}, ensure_ascii=False, indent=2))
    return 1 if errs else 0


def cmd_gate(a: argparse.Namespace) -> int:
    sha = a.candidate or _git("rev-parse", "HEAD")
    # every run directory, with or without manifest: crashed runs must surface (review of 7ca18511)
    buckets = [b for st in gate.STAGES for b in (st, f"{st}-sandbox")]   # ADR-0018: sandbox-profile runs have their own bucket
    runs = sorted(d for b in buckets if (ARTIFACTS / b / sha).is_dir() for d in (ARTIFACTS / b / sha).iterdir() if d.is_dir())
    review_file = CC_ROOT / "docs" / "acceptance" / "reviews" / f"{sha}.json"
    inp = gate.GateInputs(stage=a.stage, candidate_sha=sha, catalog=catalog(), registry=registry(), run_dirs=runs, key=verifier_key(),
                          review=json.loads(review_file.read_text()) if review_file.exists() else None,
                          approvals=load_approvals(), required_tests=required_tests(), spec_digest=spec_digest(),
                          author_identities=set(a.authors.split(",")) if a.authors else set())
    result = gate.evaluate(inp)
    out = ARTIFACTS / a.stage / sha / f"gate-{datetime.now(UTC).strftime('%Y%m%dT%H%M%SZ')}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, indent=2, ensure_ascii=False))
    print(json.dumps({**result, "runs_considered": [r.name for r in runs], "written_to": str(out.relative_to(CC_ROOT))}, ensure_ascii=False, indent=2))
    return {"GO": 0, "NO-GO": 1, "BLOCKED": 2}[result["verdict"]]


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="cc-evidence")
    sub = p.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("collect")
    c.add_argument("--run-dir", required=True)
    c.add_argument("--stage", required=True)
    c.add_argument("--expected", default="")
    c.add_argument("--profile", default="fake")
    c.add_argument("--env-digest", required=True)
    c.add_argument("--command-ref", required=True)
    c.add_argument("--started-at", required=True)
    c.add_argument("--finished-at", required=True)
    c.add_argument("--candidate")
    c.add_argument("--case-override")
    c.add_argument("--terminal", action="store_true")
    c.add_argument("--runner-exit", type=int, default=0)
    c.set_defaults(fn=cmd_collect)
    v = sub.add_parser("verify")
    v.add_argument("--run-dir", required=True)
    v.set_defaults(fn=cmd_verify)
    sl = sub.add_parser("select")
    sl.add_argument("--stage", required=True, choices=gate.STAGES)
    sl.add_argument("--suite", required=True, choices=sorted(SUITE_GLOBS))
    sl.add_argument("--profile", default="fake", choices=["fake", "sandbox", "live"])
    sl.set_defaults(fn=cmd_select)
    g = sub.add_parser("gate")
    g.add_argument("--stage", required=True)
    g.add_argument("--candidate")
    g.add_argument("--authors", default="")
    g.set_defaults(fn=cmd_gate)
    a = p.parse_args(argv)
    return int(a.fn(a))


if __name__ == "__main__":
    sys.exit(main())
