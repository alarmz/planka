"""S5 test catalog (ADR-0016 §1, SPEC §10/§12): the Git-versioned case catalog + W8 registry merged into one row per case.
TDD RED: cc_engine.evidence.catalog does not exist before the GREEN phase; imports are lazy so collection never aborts."""
from __future__ import annotations

import pytest


def cat():
    from cc_engine.evidence import catalog as m
    return m


def case(cid: str, req: str | None = None, stage: str = "S0", **kw):
    return {"case_id": cid, "requirement_id": req or f"FR-{cid}", "stage": stage, "owner": "W8", "profile": "fake", "mode": "ui",
            "title": f"title {cid}", "required": True, "required_evidence": ["video", "assertion_result"], "revision": 1,
            "executable_path": None, "status": "PLANNED", **kw}


def entry(cid: str, req: str | None = None, **kw):
    return {"case_id": cid, "requirement_id": req or f"FR-{cid}", "executable_path": f"tests/e2e/{cid}.spec.ts", "title": f"{cid} | t",
            "required": True, "profile": "fake", "revision": 1, "mode": "ui", "runner": "playwright", **kw}


def test_merge_marks_registered_cases_and_keeps_planned_ones():
    rows = cat().merge({"catalog_revision": 3, "cases": [case("B0-001"), case("E5-001", stage="S5")]},
                       {"catalog_revision": 7, "entries": [entry("B0-001")]})
    by = {r["case_id"]: r for r in rows}
    assert by["B0-001"]["status"] == "REGISTERED" and by["B0-001"]["path"] == "tests/e2e/B0-001.spec.ts"
    assert by["E5-001"]["status"] == "PLANNED" and by["E5-001"]["path"] is None, "a case not yet built is PLANNED, never shown as tested"
    assert by["B0-001"]["stage"] == "S0" and by["B0-001"]["required_evidence"] == ["video", "assertion_result"]
    assert {r["catalog_revision"] for r in rows} == {3} and {r["registry_revision"] for r in rows} == {7}


def test_merge_refuses_a_registry_entry_for_an_unknown_case():
    with pytest.raises(ValueError, match="X9-001"):
        cat().merge({"catalog_revision": 1, "cases": [case("B0-001")]}, {"catalog_revision": 1, "entries": [entry("X9-001")]})


def test_merge_refuses_a_registry_entry_whose_requirement_differs_from_the_catalog():
    with pytest.raises(ValueError, match="B0-001"):
        cat().merge({"catalog_revision": 1, "cases": [case("B0-001")]},
                    {"catalog_revision": 1, "entries": [entry("B0-001", req="FR-OTHER")]})


def test_merge_refuses_a_registry_that_changes_the_mandatory_flag():
    """The UI and the registry may not change mandatory status; only the protected catalog does (SPEC §10)."""
    with pytest.raises(ValueError, match="required"):
        cat().merge({"catalog_revision": 1, "cases": [case("B0-001")]},
                    {"catalog_revision": 1, "entries": [entry("B0-001", required=False)]})


def test_merge_refuses_duplicate_case_ids():
    with pytest.raises(ValueError, match="duplicate"):
        cat().merge({"catalog_revision": 1, "cases": [case("B0-001"), case("B0-001")]}, {"catalog_revision": 1, "entries": []})


def test_stable_ids_refuse_a_reused_case_id_with_a_new_requirement():
    with pytest.raises(ValueError, match="never reused"):
        cat().check_stable({"B0-001": "FR-B0-001"}, [{"case_id": "B0-001", "requirement_id": "FR-NEW"}])


def test_stable_ids_report_cases_that_left_the_catalog_as_retired_not_deleted():
    retired = cat().check_stable({"B0-001": "FR-B0-001", "B0-002": "FR-B0-002"}, [{"case_id": "B0-001", "requirement_id": "FR-B0-001"}])
    assert retired == ["B0-002"]


def test_coverage_lists_requirements_with_no_passing_run_of_a_registered_case():
    rows = [{"case_id": "A-1", "requirement_id": "FR-1", "status": "REGISTERED", "required": True},
            {"case_id": "A-2", "requirement_id": "FR-2", "status": "REGISTERED", "required": True},
            {"case_id": "A-3", "requirement_id": "FR-3", "status": "PLANNED", "required": True}]
    latest = {"A-1": "PASS", "A-2": "FAIL"}
    cov = cat().coverage(rows, latest)
    assert cov == {"FR-1": "covered", "FR-2": "failing", "FR-3": "planned"}
    assert cat().uncovered(cov) == ["FR-2", "FR-3"]
