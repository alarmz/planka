"""Registry ⇄ catalog traceability (SPEC §12): every registered case exists in the catalog with the same requirement/stage/profile,
its executable path exists, and every S0 required case is registered."""
import json
from pathlib import Path

from cc_evidence import manifest as mf

CC = Path(__file__).resolve().parents[2]
CATALOG = {c["case_id"]: c for c in json.loads((CC.parent / "docs/Planka_AI_Command_Center_Spec_v1.0/acceptance-cases.json").read_text())["cases"]}
REG = json.loads((CC / "tests/registry.json").read_text())


def test_registry_matches_schema():
    assert mf.schema_errors(REG, "test-registry.schema.json") == []


def test_registry_entries_trace_to_catalog_and_exist():
    for e in REG["entries"]:
        c = CATALOG[e["case_id"]]
        assert (e["requirement_id"], e["profile"], e["mode"], e["required"]) == (c["requirement_id"], c["profile"], c["mode"], c["required"]), e["case_id"]
        assert (CC / e["executable_path"]).is_file(), e["executable_path"]


def test_all_s0_required_cases_registered():
    reg = {e["case_id"] for e in REG["entries"]}
    assert {cid for cid, c in CATALOG.items() if c["stage"] == "S0" and c["required"]} <= reg


def test_catalog_has_72_unique_cases():
    assert len(CATALOG) == 72
