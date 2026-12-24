import pytest
from cc_engine.domain.errors import ApiError


@pytest.mark.parametrize(("base", "latest", "content", "expected"), [
    (0, 0, "字" * 4000, 1), (1, 1, "", 2),
], ids=["first", "clear"])
def test_revision(base, latest, content, expected):  # PM9-R1, PM9-R4
    from cc_engine.domain.guidance import next_revision

    assert next_revision(content, base, latest) == expected


@pytest.mark.parametrize(("content", "base", "status"), [
    ("old", 0, 409), ("future", 2, 409), ("字" * 4001, 1, 400), ("\x00", 1, 400),
], ids=["stale", "future", "too_long", "nul"])
def test_rejected_update(content, base, status):  # PM9-R3, PM9-R4
    from cc_engine.domain.guidance import next_revision

    with pytest.raises(ApiError) as error:
        next_revision(content, base, 1)
    assert error.value.status == status


@pytest.mark.parametrize("revision", [None, 3])
def test_attempt_exposes_snapshot(revision):  # PM9-R5
    from cc_engine.api.app import attempt_json

    row = dict.fromkeys("id task_id stage_kind seq agent_id lease_epoch state exit_code failure_class started_at finished_at".split())
    row["guidance_revision"] = revision
    assert attempt_json(row)["guidance_revision"] == revision


@pytest.mark.parametrize("content,expected", [("", None), (" \t\n　", None), ("  keep  ", 2)])
def test_snapshot_after_edit(content, expected):  # PM9-R4, PM9-R5, m1/m3
    from cc_engine.domain.guidance import snapshot_revision

    assert snapshot_revision({"revision": 2, "content": content}) == expected
    assert snapshot_revision(None) is None
