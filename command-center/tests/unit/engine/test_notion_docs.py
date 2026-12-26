import json

import pytest
from cc_engine.domain.errors import ApiError


def test_unicode_batches():  # N7-R7
    from cc_engine.domain.notion_docs import batches

    source = "甲😁\n" * 80000 + "尾"
    groups = list(batches(source))
    assert len(groups) >= 2
    assert all(0 < len(group) <= 100 for group in groups)
    parts = [b["paragraph"]["rich_text"][0]["text"]["content"] for g in groups for b in g]
    assert max(map(len, parts)) <= 2000
    assert "".join(parts) == source


def test_summary_whitelist_and_scan():  # N7-R8
    from cc_engine.domain.notion_docs import render

    for kind in ("task", "run"):
        row = dict(
            title="example",
            status="pass",
            link="https://cc.invalid/test-runs/x",
            log="PRIVATE",
            attachments="PRIVATE",
            diff="PRIVATE",
            manifest="PRIVATE",
            evidence="PRIVATE",
            results=[dict(case_id="C1", status="pass", log="PRIVATE")],
        )
        body = json.dumps(render(kind, row))
        assert row["link"] in body and "PRIVATE" not in body
    for value in ("glpat-" + "x" * 21, "ntn_" + "y" * 32, "password=example", "diff --git a/a b/a"):
        with pytest.raises(ApiError, match="secret|restricted"):
            render("spec", dict(title="sample", content_markdown=value, link="/", proposal={}))


def test_database_preview_uses_uuid_and_stable_digest():  # N7-R6,R10
    from uuid import uuid4

    from cc_engine.domain.notion_docs import ADR, payload

    s = dict(project_id=uuid4(), name="Project", kind="database", destination=uuid4())
    doc = next(ADR.glob("ADR-0021-*.md")).name
    a = payload(None, s, "adr", doc, "https://cc.invalid", "2026-01-01")
    b = payload(None, s, "adr", doc, "https://cc.invalid", "2026-01-02")
    assert a["digest"] == b["digest"]
    assert a["parent"] == {"database_id": str(s["destination"])}
    assert set(a["properties"]) == {"標題", "類型", "專案", "版本", "狀態", "Command Center", "歸檔時間"}
    assert a["properties"]["歸檔時間"] == {"date": {"start": "2026-01-01"}}
    assert a["batches"] == b["batches"]


def test_adr_choices_and_metadata_scan():  # N7-R8,R10
    from cc_engine.domain.notion_docs import adr_choices, render

    choices = adr_choices()
    assert "ADR-0021-manual-agent-assignment.md" in choices
    assert "PHASE2-SUMMARY.md" not in choices
    with pytest.raises(ApiError, match="secret"):
        render("run", dict(title="run", link="/", status="PASS", revision="ghp_" + "z" * 36, results=[]))
