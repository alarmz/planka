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
    assert all(len(part.encode("utf-16-le")) <= 4000 for part in parts)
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


def test_adr_directory(monkeypatch, tmp_path):  # FIX-E6 M3, N7-R10
    from cc_engine.domain.notion_docs import adr_choices, read

    directory = tmp_path / "adrs"
    monkeypatch.setenv("CC_ADR_DIR", str(directory))
    doc = "ADR-9999-custom.md"
    for call in (adr_choices, lambda: read(None, "pid", "adr", doc, "")):
        with pytest.raises(ApiError, match="CC_ADR_DIR") as error:
            call()
        assert (error.value.status, error.value.code) == (503, "adr_directory_unavailable")
    directory.mkdir()
    (directory / doc).write_text("custom content")
    assert adr_choices() == [doc]
    assert "custom content" in read(None, "pid", "adr", doc, "")["text"]


def test_scan_reasons_and_prose():  # FIX-E6 m3, N7-R8
    from cc_engine.domain.notion_docs import scan

    scan("password: 至少 12 字元\ntoken: short\npassword: minimum 12 characters\nAPI key: use the settings page")
    for value, rule in (
        ("api_key: " + "Z3" * 8, "credential"),
        ("token: " + "A2" * 4, "credential"),
        ("ntn_" + "x" * 24, "notion"),
        ("glpat-" + "z" * 21, "secret_scan"),
    ):
        with pytest.raises(ApiError) as error:
            scan("heading\n\n" + value)
        exc = error.value
        assert exc.status == 422 and exc.code == "secret_detected"
        assert exc.details == {"rule": rule, "line": 3}
        assert rule in exc.message and "line 3" in exc.message
        assert value[-10:] not in exc.message + str(exc.details)


@pytest.mark.parametrize("number", ["0004", "0019", "0023", "0025"])
def test_existing_adr_is_exportable(number):  # FIX-E6 m3, N7-R8
    from cc_engine.domain.notion_docs import adr_choices, read

    doc = next(name for name in adr_choices() if name.startswith(f"ADR-{number}-"))
    assert doc in read(None, "pid", "adr", doc, "")["text"]


def test_unicode_metadata():  # FIX-E6 待確認 1, N7-R7
    from cc_engine.domain.notion_docs import rich

    source = "甲" * 1999 + "😀" * 1001
    parts = [item["text"]["content"] for item in rich(source)]
    assert "".join(parts) == source
    assert all(len(part) <= 2000 and len(part.encode("utf-16-le")) <= 4000 for part in parts)


def test_no_relative_links_when_public_url_missing():  # FIX-E6 待確認 6, N7-R6,R8
    from cc_engine.domain.notion_docs import adr_choices, payload, render

    settings = dict(project_id="pid", name="CC", kind="database", destination="db")
    data = payload(None, settings, "adr", next(name for name in adr_choices() if name.startswith("ADR-0021-")), "", "2026-01-01")
    assert "Command Center" not in data["properties"]
    text = data["batches"][0][0]["paragraph"]["rich_text"][0]["text"]["content"]
    assert "/projects/pid" not in text and '"link":' not in text
    run = render("run", dict(title="test", status="PASS", results=[], link="", evidence_links=["/api/v1/evidence/id/content"]))
    assert '"link":' not in run["text"] and "evidence_links" not in run["text"]
