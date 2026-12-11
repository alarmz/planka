"""Evidence collector: turns raw runner output into the canonical run layout + signed manifest (SPEC §10).

Inputs inside <run_dir>:
  raw/            Playwright outputDir/reporters (results.json, junit.xml, html/, test-results/, assertions/)
  raw-terminal/   pytest junit.xml + <case>/assertions.json
  terminal/       script(1) recording (session.typescript/.timing) + command.log
  app-logs/       service logs captured by the wrapper
Writes e2e/<case>/<retry>/..., terminal/<case>/..., manifest.json.
"""
from __future__ import annotations

import base64
import hashlib
import json
import re
import shutil
import xml.etree.ElementTree as ET  # noqa: S405 - junit produced by our own runner inside the run dir
from pathlib import Path
from typing import Any

from . import manifest as mf
from .verify import REQUIRED

PW_STATUS = {"passed": "PASS", "failed": "FAIL", "timedOut": "FAIL", "skipped": "SKIPPED", "interrupted": "INFRA_ERROR"}
VERDICT_ORDER = ["FAIL", "EVIDENCE_INCOMPLETE", "INFRA_ERROR", "BLOCKED"]
BLOCKED_MSG = re.compile(r"^(?:Failed: )?BLOCKED: ")  # pytest.fail(pytrace=False) is rendered as "Failed: <msg>"
CASE_FROM_TEST = re.compile(r"^test_([A-Z])([0-9])_([0-9]{3})(?:_|$)")


class _Builder:
    def __init__(self, run_dir: Path) -> None:
        self.run_dir = run_dir
        self.artifacts: list[dict[str, Any]] = []
        self.by_case: dict[str, list[str]] = {}

    def add(self, typ: str, case_id: str | None, path: Path, sensitivity: str = "synthetic") -> str:
        rel = path.relative_to(self.run_dir).as_posix()
        data = path.read_bytes()
        aid = f"{case_id or 'run'}-{typ}-{len(self.artifacts)}"
        self.artifacts.append({"id": aid, "type": typ, "case_id": case_id, "relpath": rel, "bytes": len(data),
                               "sha256": hashlib.sha256(data).hexdigest(), "sensitivity": sensitivity})
        if case_id:
            self.by_case.setdefault(case_id, []).append(aid)
        return aid

    def place(self, src: Path | bytes, dest: Path) -> Path:
        """Copy into the run layout. Never overwrite: a second file for the same slot (e.g. one video per page of a
        multi-page test) gets the next free name, otherwise the hash recorded for the first copy would go stale."""
        dest.parent.mkdir(parents=True, exist_ok=True)
        stem, n = dest.stem, 1
        while dest.exists():
            n += 1
            dest = dest.with_name(f"{stem}-p{n}{dest.suffix}")
        if isinstance(src, bytes):
            dest.write_bytes(src)
        else:
            shutil.copyfile(src, dest)
        return dest


def _iter_specs(node: dict[str, Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = list(node.get("specs", []))
    for s in node.get("suites", []):
        out += _iter_specs(s)
    return out


def _collect_playwright(b: _Builder, raw: Path, statuses: dict[str, list[str]], counts: dict[str, int], durations: dict[str, int],
                        attempts: dict[str, int], tests: dict[str, list[dict[str, str]]], failed_asserts: set[str]) -> None:
    results_file = raw / "results.json"
    if not results_file.is_file():
        return
    report = json.loads(results_file.read_text())
    assertion_files = {}
    for f in (raw / "assertions").glob("*.json") if (raw / "assertions").is_dir() else []:
        d = json.loads(f.read_text())
        assertion_files[(d.get("case_id"), d.get("retry", 0))] = f
    for spec in _iter_specs(report):
        for test in spec.get("tests", []):
            cid = next((a["description"] for a in test.get("annotations", []) if a.get("type") == "case_id"), None)
            if not cid:
                continue
            for res in test.get("results", []):
                retry = int(res.get("retry", 0))
                base = b.run_dir / "e2e" / cid / str(retry)
                st = PW_STATUS.get(res.get("status", ""), "INFRA_ERROR")
                statuses.setdefault(cid, []).append(st)
                tests.setdefault(cid, []).append({"name": spec.get("title", "?"), "status": st})
                durations[cid] = durations.get(cid, 0) + int(res.get("duration", 0))
                attempts[cid] = max(attempts.get(cid, 0), retry)
                step = 0
                for att in res.get("attachments", []):
                    name, ctype = att.get("name", ""), att.get("contentType", "")
                    src: Path | bytes | None = Path(att["path"]) if att.get("path") else (base64.b64decode(att["body"]) if att.get("body") else None)
                    if src is None or (isinstance(src, Path) and not src.is_file()):
                        continue
                    # traces/videos contain the synthetic login and bearer tokens -> restricted (review of 7ca18511)
                    if name == "video":
                        b.add("video", cid, b.place(src, base / "video.webm"), sensitivity="restricted")
                    elif name == "trace":
                        b.add("trace", cid, b.place(src, base / "trace.zip"), sensitivity="restricted")
                    elif name == "screenshot" and ctype == "image/png":
                        b.add("final_screenshot", cid, b.place(src, base / "final.png"))
                    elif name.startswith("checkpoint-") and ctype == "image/png":
                        step += 1
                        b.add("checkpoint_screenshot", cid, b.place(src, base / "steps" / f"{step:02d}-{name[11:]}.png"))
                    elif name == "console-errors.json":
                        b.add("console_log", cid, b.place(src, base / "console.json"))
                    elif ctype == "application/json":
                        b.add("assertion_result", cid, b.place(src, base / f"attach-{re.sub(r'[^A-Za-z0-9._-]', '_', name)}"))
                af = assertion_files.get((cid, retry))
                if af:
                    d = json.loads(af.read_text())
                    counts[cid] = counts.get(cid, 0) + len(d.get("assertions", []))
                    if any(a.get("ok") is False for a in d.get("assertions", [])):
                        failed_asserts.add(cid)
                    b.add("assertion_result", cid, b.place(af, base / "result.json"))
    for name, typ in (("junit.xml", "junit"), ("results.json", "results_json")):
        if (raw / name).is_file():
            b.add(typ, None, raw / name)
    if (raw / "html" / "index.html").is_file():
        b.add("html_report", None, raw / "html" / "index.html")


def _collect_pytest(b: _Builder, raw: Path, statuses: dict[str, list[str]], counts: dict[str, int], durations: dict[str, int],
                    case_override: str | None = None, suite_ref: str = "", tests: dict[str, list[dict[str, str]]] | None = None,
                    failed_asserts: set[str] | None = None) -> list[str]:
    tests = tests if tests is not None else {}
    failed_asserts = failed_asserts if failed_asserts is not None else set()
    junit = raw / "junit.xml"
    seen: list[str] = []
    if not junit.is_file():
        return seen
    for tc in ET.parse(junit).getroot().iter("testcase"):  # noqa: S314
        m = CASE_FROM_TEST.match(tc.get("name", ""))
        if m:
            cid = f"{m.group(1)}{m.group(2)}-{m.group(3)}"
        elif case_override:
            cid = case_override
        else:
            continue
        if cid not in seen:
            seen.append(cid)
        durations[cid] = durations.get(cid, 0) + int(float(tc.get("time", "0")) * 1000)
        fails = [e for e in tc if e.tag in ("failure", "error")]
        if any(e.tag == "skipped" for e in tc):
            st = "SKIPPED"
        elif not fails:
            st = "PASS"
        elif all(BLOCKED_MSG.match(e.get("message") or "") for e in fails):
            st = "BLOCKED"
        else:
            st = "FAIL"
        statuses.setdefault(cid, []).append(st)
        if not m and case_override:
            continue  # suite-level case: individual names are not registry nodes; summarised below
        tests.setdefault(cid, []).append({"name": tc.get("name", "?"), "status": st})
    b.add("junit", None, junit)
    term = b.run_dir / "terminal"
    for cid in seen:
        af = raw / cid / "assertions.json"
        if case_override == cid and not af.is_file():
            tests.setdefault(cid, []).append({"name": f"@suite:{suite_ref}", "status": _aggregate(statuses.get(cid, []))})
        if af.is_file():
            recs = json.loads(af.read_text())
            counts[cid] = len(recs)
            if any(r.get("ok") is False for r in recs):
                failed_asserts.add(cid)
        elif case_override == cid:  # suite mapped wholesale to one case: each passing testcase is >= 1 assertion
            counts[cid] = sum(1 for _ in ET.parse(junit).getroot().iter("testcase"))  # noqa: S314
            af.parent.mkdir(parents=True, exist_ok=True)
            af.write_text(json.dumps([{"case_id": cid, "testcase": tc.get("name"), "ok": not [e for e in tc if e.tag in ("failure", "error")]}
                                      for tc in ET.parse(junit).getroot().iter("testcase")], indent=2))  # noqa: S314
        if af.is_file():
            b.add("assertion_result", cid, b.place(af, term / cid / "assertions.json"))
        for fname, typ in (("command.log", "command_log"), ("session.typescript", "terminal_recording"), ("session.timing", "terminal_recording")):
            if (term / fname).is_file():
                b.add(typ, cid, term / fname)
    return seen


def _aggregate(seen: list[str]) -> str:
    """Statuses of all testcases/attempts of one case within ONE run: the strictest wins.
    Flakiness (same test, same candidate, different outcomes across runs) is the gate's job, not this function's."""
    for s in ("FAIL", "INFRA_ERROR", "BLOCKED", "SKIPPED"):
        if s in seen:
            return s
    return "PASS" if seen else "NOT_RUN"


def build_manifest(run_dir: Path, *, run_id: str, key: bytes, expected_case_ids: list[str], terminal_case_override: str | None = None,
                   suite_ref: str = "tests/contract", runner_exit: int = 0, **meta: Any) -> dict[str, Any]:
    b = _Builder(run_dir)
    statuses: dict[str, list[str]] = {}
    counts: dict[str, int] = {}
    durations: dict[str, int] = {}
    attempts: dict[str, int] = {}
    tests: dict[str, list[dict[str, str]]] = {}
    failed_asserts: set[str] = set()
    _collect_playwright(b, run_dir / "raw", statuses, counts, durations, attempts, tests, failed_asserts)
    terminal_cases = _collect_pytest(b, run_dir / "raw-terminal", statuses, counts, durations, terminal_case_override, suite_ref, tests, failed_asserts)

    logs = sorted((run_dir / "app-logs").glob("*.log")) if (run_dir / "app-logs").is_dir() else []
    for cid in statuses:
        for lg in logs:
            b.add("service_log", cid, lg, sensitivity="internal")

    results = []
    types_by_id = {a["id"]: a["type"] for a in b.artifacts}
    for cid in list(dict.fromkeys([*expected_case_ids, *statuses])):
        status = _aggregate(statuses.get(cid, []))
        mode = "terminal" if cid in terminal_cases else "ui"
        present = {types_by_id[i] for i in b.by_case.get(cid, [])}
        if status == "PASS" and cid in failed_asserts:
            status = "FAIL"  # a recorded assertion failed even though the runner reported pass
        if status == "PASS" and any(t not in present for t in REQUIRED[mode]):
            status = "EVIDENCE_INCOMPLETE"
        results.append({"case_id": cid, "revision": 1, "status": status, "attempt": attempts.get(cid, 0),
                        "duration_ms": durations.get(cid, 0), "assertions_count": counts.get(cid, 0), "evidence_ids": b.by_case.get(cid, []),
                        "tests": tests.get(cid, [])})

    # Runner exit code must agree with results (SPEC §10): non-zero exit not explained by a FAIL/BLOCKED/... result = INFRA_ERROR.
    if runner_exit != 0 and all(r["status"] in ("PASS", "NOT_RUN") for r in results):
        for r in results:
            if r["status"] == "PASS":
                r["status"] = "INFRA_ERROR"

    st = {r["status"] for r in results}
    verdict = next((v for v in VERDICT_ORDER if v in st), None)
    if verdict is None:
        verdict = "FAIL" if "FLAKY" in st else "BLOCKED" if st & {"NOT_RUN", "SKIPPED"} else "PASS"
    m: dict[str, Any] = {"schema_version": 1, "run_id": run_id, "task_id": None, **meta, "expected_case_ids": expected_case_ids,
                         "results": results, "artifacts": b.artifacts, "verdict": verdict, "signature_ref": None}
    errs = mf.schema_errors(m, "evidence-manifest.schema.json")
    if errs:
        raise ValueError("collector produced invalid manifest: " + "; ".join(errs))
    m["signature_ref"] = mf.sign(m, key)
    (run_dir / "manifest.json").write_text(json.dumps(m, ensure_ascii=False, indent=2))
    return m
