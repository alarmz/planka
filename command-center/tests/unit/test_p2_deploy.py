"""Deployment details of phase 2 that the second-pass reviews asked for (P2-VA minor 5 and 10, P2-VB #5 and #6)."""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]


def test_every_script_writes_engine_secrets_under_the_one_mounted_directory():  # P2-VA 10 / P2-VB 6
    """The Engine mounts CC_SECRETS_HOST_DIR. A script that writes below $STATE_DIR/secrets instead puts the files where an
    Engine with an overridden directory never sees them."""
    lib = (ROOT / "scripts/lib.sh").read_text()
    assert len(re.findall(r"\$STATE_DIR/\$_sec\b", lib)) == 1, "the default is derived in exactly one place"
    for name in ("lib.sh", "ldap-up.sh", "env-up.sh", "notion-fake.sh"):
        text = (ROOT / "scripts" / name).read_text()
        code = "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))
        assert "$STATE_DIR/secrets" not in code, f"{name} hard-codes the secrets directory"
    # the mount source exists before compose runs: docker would otherwise create it as root and nothing could write to it
    dc = lib[lib.index("dc() {"):]
    assert 'mkdir -p "$CC_SECRETS_HOST_DIR"' in dc[:dc.index("docker compose")]


def test_the_test_directory_image_installs_pinned_packages():  # P2-VA 5 (repo rule: no floating versions)
    text = (ROOT / "deploy/s1/ldap/Dockerfile").read_text()
    assert "INTEGRATOR" not in text
    install = text[text.index("apt-get install"):].split("&&")[0]
    for package in ("slapd", "ldap-utils"):
        assert re.search(rf"\b{package}=\d[\w.+~:-]*", install), f"{package} has no version"


class Conn:
    def __init__(self) -> None:
        self.calls: list[tuple[str, Any]] = []

    def execute(self, sql: str, params: Any = None) -> Any:
        self.calls.append((" ".join(sql.split()), params))


def test_a_new_notion_page_does_not_inherit_the_old_pages_success_time():  # P2-VB 5
    """When the archived page is gone and a new one is being written, the status must not show the new page's address next
    to the time the old page was completed: the time goes with the page."""
    from cc_engine.domain import notion

    conn = Conn()
    notion.set_page(conn, ["job-1", 4], None)
    notion.set_page(conn, ["job-1", 4], "0b0f6f3e-6f0c-4c53-9a1c-0c5f0e0f7a11")
    for sql, _ in conn.calls:
        assert "notion_page_id=%s" in sql.replace(" = ", "=")
        assert re.search(r"archived_at\s*=\s*case when notion_page_id is distinct from %s(::uuid)? then null else archived_at end", sql), sql
        assert sql.rstrip().endswith("where id=%s and generation=%s")          # still fenced to this job's generation
    assert [p[-2:] for _, p in conn.calls] == [["job-1", 4], ["job-1", 4]]
    assert conn.calls[0][1][:2] == [None, None] and conn.calls[1][1][0] == conn.calls[1][1][1] != None  # noqa: E711
