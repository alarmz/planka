from datetime import date, timedelta

import pytest


@pytest.mark.parametrize(("days", "done", "total", "expected"), [
    (-3, 4, 5, "off_track"), (-1, 5, 5, "on_track"), (-1, 0, 0, "on_track"),
    (0, 3, 5, "at_risk"), (3, 3, 5, "at_risk"), (3, 4, 5, "on_track"), (4, 3, 5, "on_track"),
])
def test_deadline(days, done, total, expected):
    # PM7-R1, PM7-R3
    from cc_engine.domain.milestones import health, item

    today = date(2026, 12, 31)
    m = item(dict(id="m", name="v1", target_date=today + timedelta(days=days), done=done, total=total), today)
    assert m["overdue_days"] == (3 if days == -3 else 0)
    assert m["overdue"] is (days == -3)
    assert health({"active": 1, "today": today}, [m])["health"] == expected


def test_precedence():
    # PM7-R1, PM7-R2
    from cc_engine.domain.milestones import health

    counts = dict(active=1, failed=1, attention=2, questions=1, approvals=1, blocked=1, held=1)
    result = health(counts, [])
    assert result["health"] == "off_track"
    assert len(result["health_reasons"]) == 6
    assert "2 個任務需處理" in result["health_reasons"]
    assert health({**counts, "active": 0}, []) == {"health": "inactive", "health_reasons": []}
    assert health({"active": 1}, []) == {"health": "on_track", "health_reasons": []}


@pytest.mark.parametrize(("method", "path"), [
    ("GET", "/projects/{projectId}/milestones"),  # PM7-R1 PM7-R2 PM7-R3
    ("POST", "/projects/{projectId}/milestones"),  # PM7-R7
    ("PATCH", "/milestones/{milestoneId}"),  # PM7-R7
    ("DELETE", "/milestones/{milestoneId}"),  # PM7-R6
    ("PUT", "/tasks/{taskId}/milestone"),  # PM7-R4
    ("PUT", "/projects/{projectId}/status-note"),  # PM7-R5
])
def test_routes(method, path):
    from cc_engine.api import pm_milestones
    from fastapi import FastAPI

    app = FastAPI()
    pm_milestones.register(app, None, "/api/v1")
    assert method.lower() in app.openapi()["paths"]["/api/v1" + path]


def test_task_label():
    # PM7-R4 PM7-R6 PM7-R12
    from uuid import uuid4

    from cc_engine.domain.service import task_digest, task_json

    task = dict(id=uuid4(), project_id=uuid4(), planka_card_id=None, requirement_ids=[], state="HOLD", priority=1,
                version=3, approval_id=uuid4(), release_policy="manual", title="test", capability="dev", created_at=None,
                updated_at=None, pinned_agent=None, retry_budget=0, inactivity_s=1, total_s=2, acceptance_policy="default")
    digest = task_digest(task)
    mid = uuid4()
    task["milestone_id"] = mid
    assert task_json(task)["milestone_id"] == str(mid)
    assert task_digest(task) == digest
    task["milestone_id"] = None
    assert task_json(task)["milestone_id"] is None


@pytest.mark.parametrize("body", [
    {"name": "  "}, {"name": "里" * 81}, {"target_date": "2026-02-29"}, {"target_date": "20261231"},
])
def test_invalid_fields(body):
    # PM7-R7: reject malformed data before attempting persistence.
    from cc_engine.domain.errors import ApiError
    from cc_engine.domain.milestones import save

    with pytest.raises(ApiError) as error:
        save(None, "project", body, "milestone")
    assert error.value.status == 400
