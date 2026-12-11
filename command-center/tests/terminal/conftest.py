"""Terminal acceptance helpers. `blocked()` marks a case BLOCKED (human decision / authorization missing).
The collector maps the 'BLOCKED:' prefix to status BLOCKED, which the gate never treats as PASS."""
from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


def blocked(reason: str) -> None:
    pytest.fail(f"BLOCKED: {reason}", pytrace=False)


def run(cmd: list[str], **kw) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, cwd=ROOT, text=True, capture_output=True, check=False, **kw)


@pytest.fixture()
def record(request):
    """Write assertion results for the evidence collector: $CC_TERMINAL_DIR/<case>/assertions.json."""
    out = Path(os.environ.get("CC_TERMINAL_DIR", ROOT / "artifacts" / "local-terminal"))
    items: list[dict] = []

    def _rec(case_id: str, name: str, ok: bool, detail: object = None) -> bool:
        items.append({"case_id": case_id, "assertion": name, "ok": bool(ok), "detail": detail})
        d = out / case_id
        d.mkdir(parents=True, exist_ok=True)
        (d / "assertions.json").write_text(json.dumps(
            [i for i in items if i["case_id"] == case_id], ensure_ascii=False, indent=2))
        return bool(ok)

    yield _rec
