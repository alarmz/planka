"""Test catalog (ADR-0016 §1, SPEC §10/§12).

The protected, Git-versioned case catalog (acceptance-cases.json) is the source of case IDs, requirements and mandatory
status; the W8 registry (tests/registry.json) only says which cases have an executable test. A case without a registry
entry is PLANNED and never shown as tested. Case IDs are never reused: a case keeps its requirement forever, and a case
that leaves the catalog is retired, not deleted.
"""
from __future__ import annotations

from typing import Any


def merge(catalog: dict[str, Any], registry: dict[str, Any]) -> list[dict[str, Any]]:
    cases: dict[str, dict[str, Any]] = {}
    for c in catalog["cases"]:
        if c["case_id"] in cases:
            raise ValueError(f"duplicate case id in the catalog: {c['case_id']}")
        cases[c["case_id"]] = c
    entries: dict[str, dict[str, Any]] = {}
    for e in registry.get("entries", []):
        cid = e["case_id"]
        c = cases.get(cid)
        if c is None:
            raise ValueError(f"registry entry for a case that is not in the catalog: {cid}")
        if cid in entries:
            raise ValueError(f"duplicate registry entry: {cid}")
        if e["requirement_id"] != c["requirement_id"]:
            raise ValueError(f"registry entry {cid} names requirement {e['requirement_id']}, the catalog says {c['requirement_id']}")
        if bool(e.get("required", c["required"])) != bool(c["required"]):
            raise ValueError(f"registry entry {cid} changes the required (mandatory) flag; only the protected catalog may")
        entries[cid] = e
    rows = []
    for cid, c in cases.items():
        e = entries.get(cid)
        rows.append({"case_id": cid, "requirement_id": c["requirement_id"], "stage": c["stage"], "title": c["title"],
                     "mode": c.get("mode"), "profile": c.get("profile"), "required": bool(c["required"]),
                     "required_evidence": list(c.get("required_evidence") or []), "revision": int(c.get("revision") or 1),
                     "path": e["executable_path"] if e else None, "status": "REGISTERED" if e else "PLANNED",
                     "runner": e.get("runner") if e else None, "test_nodes": list(e.get("test_nodes") or []) if e else [],
                     "catalog_revision": int(catalog["catalog_revision"]), "registry_revision": int(registry["catalog_revision"])})
    return rows


def check_stable(existing: dict[str, str], rows: list[dict[str, Any]]) -> list[str]:
    """`existing` = case_id -> requirement_id already stored. Returns the case ids that left the catalog (to retire)."""
    seen = set()
    for r in rows:
        seen.add(r["case_id"])
        old = existing.get(r["case_id"])
        if old is not None and old != r["requirement_id"]:
            raise ValueError(f"case id {r['case_id']} is never reused: it belongs to {old}, not {r['requirement_id']}")
    return sorted(set(existing) - seen)


def coverage(rows: list[dict[str, Any]], latest: dict[str, str]) -> dict[str, str]:
    """Per requirement: covered (every registered case of it last PASSed), failing, untested or planned."""
    out: dict[str, str] = {}
    rank = {"covered": 0, "untested": 1, "planned": 2, "failing": 3}
    for r in rows:
        if r["status"] != "REGISTERED":
            s = "planned"
        else:
            last = latest.get(r["case_id"])
            s = "covered" if last == "PASS" else "untested" if last is None else "failing"
        cur = out.get(r["requirement_id"])
        out[r["requirement_id"]] = s if cur is None or rank[s] > rank[cur] else cur
    return out


def uncovered(cov: dict[str, str]) -> list[str]:
    return sorted(k for k, v in cov.items() if v != "covered")
