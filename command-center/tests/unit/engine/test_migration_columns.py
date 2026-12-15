"""Every column the Engine writes with `update engine.<table> set ...` / `insert into engine.<table> (...)` must be
created by some migration. Guards the defect behind official GREEN e2e fd3af505 (attempts.base_sha never created)."""
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3] / "engine" / "cc_engine"
MIGRATIONS = ROOT / "db" / "migrations" / "versions"


def _schema() -> dict[str, set[str]]:
    cols: dict[str, set[str]] = {}
    for f in sorted(MIGRATIONS.glob("*.py")):
        sql = f.read_text()
        for m in re.finditer(r"create table engine\.(\w+)\s*\((.*?)\n\);", sql, re.S):
            body = cols.setdefault(m.group(1), set())
            for line in m.group(2).splitlines():
                w = line.strip().split()
                if w and w[0] not in ("unique", "primary", "check", "constraint", "foreign", "exclude"):
                    body.add(w[0].strip(","))
        for m in re.finditer(r"alter table engine\.(\w+)((?:\s*\n?\s*add column[^;]*?)+);", sql, re.S):
            for c in re.findall(r"add column (?:if not exists )?(\w+)", m.group(2)):
                cols.setdefault(m.group(1), set()).add(c)
    return cols


def _writes() -> list[tuple[str, str, str]]:
    out = []
    for f in ROOT.rglob("*.py"):
        if "migrations" in f.parts:
            continue
        src = f.read_text()
        for m in re.finditer(r"update engine\.(\w+)\s+(?:\w+\s+)?set\s+(.*?)(?:\bwhere\b|\breturning\b|\"\"\"|\")", src, re.S):
            for c in re.findall(r"(?:^|,)\s*(\w+)\s*=", m.group(2)):
                out.append((f.name, m.group(1), c))
        for m in re.finditer(r"insert into engine\.(\w+)\s*\(([\w\s,]+)\)", src):
            for c in m.group(2).split(","):
                out.append((f.name, m.group(1), c.strip()))
    return out


def test_every_written_column_is_created_by_a_migration() -> None:
    schema = _schema()
    assert "attempts" in schema and "tasks" in schema
    missing = sorted({(f, t, c) for f, t, c in _writes() if t in schema and c not in schema[t]})
    assert not missing, f"columns written but never created: {missing}"


def test_scanner_sees_the_git_columns() -> None:
    writes = {(t, c) for _, t, c in _writes()}
    assert ("attempts", "base_sha") in writes and ("attempts", "candidate_sha") in writes
