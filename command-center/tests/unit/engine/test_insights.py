"""PM-6 Insights (ADR-0028 §7): every number is a pure function of rows, checked here with fixed data.

The 〔整〕 acceptance tests live in tests/integration_pm/test_insights.py; these pin the same rules without a database."""
from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from cc_engine.domain import insights
from cc_engine.domain.errors import ApiError

T0 = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)


def at(minutes: float) -> datetime:
    return T0 + timedelta(minutes=minutes)


def timeline(*steps: tuple[str, float]) -> list[tuple[datetime, str, str]]:
    """('RUNNING', 10) = enter RUNNING at minute 10. The task starts in DRAFT at minute 0."""
    out, prev = [], "DRAFT"
    for state, minute in steps:
        out.append((at(minute), prev, state))
        prev = state
    return out


def dev(state: str = "succeeded", failure_class: str | None = None) -> dict:
    return {"stage_kind": "dev", "state": state, "verdict": None, "failure_class": failure_class}


def review(verdict: str | None) -> dict:
    return {"stage_kind": "review", "state": "succeeded", "verdict": verdict, "failure_class": None}


def validation(verdict: str | None) -> dict:
    return {"stage_kind": "validation", "state": "succeeded", "verdict": verdict, "failure_class": None}


# ---------------------------------------------------------------- PM6-R1 / PM6-R4: time per stage
def test_pm6_r1_known_timeline_gives_each_stage_its_time():
    # planning 2 (DRAFT 1 + WAIT_APPROVAL 1), queued 3 (READY), dev 10 (LEASED 1 + RUNNING 9), check 5, merge 20
    steps = timeline(("WAIT_APPROVAL", 1), ("READY", 2), ("LEASED", 5), ("RUNNING", 6), ("REVIEW_QUEUED", 15),
                     ("REVIEWING", 16), ("MERGE_PENDING", 20), ("DONE", 40))
    got = insights.stage_seconds(T0, steps)
    assert got == {"planning": 120, "queued": 180, "dev": 600, "check": 300, "merge": 1200}
    assert "done" not in got  # DONE ends the timeline: no stage time


def test_pm6_r4_rework_adds_both_dev_spans_and_recovery_belongs_to_the_previous_stage():
    steps = timeline(("RUNNING", 0), ("REVIEWING", 10),          # dev 10
                     ("RECOVERY_PENDING", 12),                     # review 2, then recovery from REVIEWING -> check
                     ("REVIEWING", 15),                            # recovery 3 -> check
                     ("RUNNING", 16),                              # review 1 more; changes requested
                     ("RECOVERY_PENDING", 20),                     # dev 4; recovery from RUNNING -> dev
                     ("RUNNING", 21),                              # recovery 1 -> dev
                     ("REVIEWING", 25), ("MERGE_PENDING", 26), ("DONE", 27))
    got = insights.stage_seconds(T0, steps)
    assert got["dev"] == (10 + 4 + 1 + 4) * 60
    assert got["check"] == (2 + 3 + 1 + 1) * 60
    assert got["merge"] == 60


def test_pm6_r4_needs_attention_and_cancel_requested_count_in_no_stage():
    steps = timeline(("RUNNING", 0), ("NEEDS_ATTENTION", 5), ("READY", 65), ("RUNNING", 66), ("CANCEL_REQUESTED", 70),
                     ("RUNNING", 80), ("REVIEWING", 81), ("MERGE_PENDING", 82), ("DONE", 83))
    got = insights.stage_seconds(T0, steps)
    assert got["dev"] == (5 + 4 + 1) * 60
    assert got["queued"] == 60
    assert sum(got.values()) == (83 - 60 - 10) * 60


def test_pm6_r4_recovery_after_an_unstaged_state_counts_nowhere():
    steps = timeline(("RUNNING", 0), ("NEEDS_ATTENTION", 1), ("RECOVERY_PENDING", 2), ("READY", 5), ("RUNNING", 6), ("DONE", 7))
    got = insights.stage_seconds(T0, steps)
    assert got == {"dev": 120, "queued": 60}


def test_pm6_r1_stage_rows_cover_six_stages_with_labels_median_and_samples():
    rows = insights.stage_rows([{"dev": 600, "check": 300}, {"dev": 1200}, {"dev": 900, "merge": 60}])
    assert [r["stage"] for r in rows] == ["planning", "queued", "dev", "check", "merge", "done"]
    assert [r["label"] for r in rows] == ["規劃", "待開始", "開發", "審查與驗證", "等待合併", "完成"]
    by = {r["stage"]: r for r in rows}
    assert by["dev"] == {"stage": "dev", "label": "開發", "median_s": 900, "samples": 3}
    assert by["check"]["median_s"] == 300 and by["check"]["samples"] == 1
    assert by["planning"] == {"stage": "planning", "label": "規劃", "median_s": None, "samples": 0}  # PM6-R8: no sample -> null


def test_pm6_r1_median():
    assert insights.median([]) is None
    assert insights.median([5]) == 5
    assert insights.median([1, 2, 10]) == 2
    assert insights.median([1, 2, 3, 10]) == 2.5


# ---------------------------------------------------------------- PM6-R2 / PM6-R3: first pass and dev attempts
def test_pm6_r2_one_successful_dev_and_no_negative_verdict_is_first_pass():
    a = [dev(), review("accept"), validation("pass")]
    b = [dev(), review("changes_requested"), dev(), review("accept"), validation("pass")]
    assert insights.is_first_pass(a) is True
    assert insights.is_first_pass(b) is False
    assert insights.dev_successes(a) == 1 and insights.dev_successes(b) == 2
    s = insights.summary([{"lead_s": 100, "attempts": a}, {"lead_s": 300, "attempts": b}], ci_statuses=[])
    assert s["done"] == 2
    assert s["first_pass_rate"] == 0.5
    assert s["avg_dev_attempts"] == 1.5
    assert s["lead_time_median_s"] == 200


def test_pm6_r3_needs_input_and_infrastructure_retries_do_not_break_first_pass():
    attempts = [dev("needs_input"), dev("failed", "provider_429"), dev("failed", "lease_lost"), dev(), review("accept"),
                validation("pass")]
    assert insights.is_first_pass(attempts) is True
    assert insights.dev_successes(attempts) == 1


def test_pm6_r3_ci_failure_rework_is_not_first_pass():
    attempts = [dev(), review("accept"), validation("pass"), dev(), review("accept"), validation("pass")]
    assert insights.is_first_pass(attempts) is False


def test_pm6_r3_a_failed_validation_is_not_first_pass_even_with_one_dev():
    assert insights.is_first_pass([dev(), review("accept"), validation("fail")]) is False


# ---------------------------------------------------------------- PM6-R5: CI failure rate
def test_pm6_r5_ci_failure_rate():
    assert insights.ci_failure_rate(["success", "failed", "success"]) == pytest.approx(1 / 3, abs=0.005)
    assert insights.ci_failure_rate([]) is None


# ---------------------------------------------------------------- PM6-R8: no data -> null, not 0
def test_pm6_r8_no_done_task_gives_nulls_and_zero_done():
    s = insights.summary([], ci_statuses=[])
    assert s == {"done": 0, "lead_time_median_s": None, "first_pass_rate": None, "avg_dev_attempts": None, "ci_failure_rate": None}


# ---------------------------------------------------------------- PM6-R6: days
@pytest.mark.parametrize("raw,days", [("7", 7), ("30", 30), ("90", 90), (None, 30)])
def test_pm6_r6_days_accepts_7_30_90(raw, days):
    assert insights.parse_days(raw) == days


@pytest.mark.parametrize("raw", ["", "1", "14", "abc", "-7", "7.0", "365"])
def test_pm6_r6_other_days_are_400(raw):
    with pytest.raises(ApiError) as e:
        insights.parse_days(raw)
    assert e.value.status == 400 and e.value.code == "validation_failed"


# ---------------------------------------------------------------- agents table (PM-6 畫面第四排, PM6-R7 data side)
def test_pm6_agent_rows_count_per_stage_and_sort_by_dev_attempts():
    def row(agent: str, kind: str, state: str = "succeeded", verdict: str | None = None, fc: str | None = None) -> dict:
        user = {"a1": "codex-ai01", "a2": "claude-ai01"}[agent]
        return {"agent_id": agent, "unix_user": user, "provider": user.split("-")[0], "stage_kind": kind, "state": state,
                "verdict": verdict, "failure_class": fc}

    rows = [row("a2", "dev"), row("a2", "review", verdict="accept"),
            row("a1", "dev"), row("a1", "dev", "failed", fc="provider_429"), row("a1", "dev", "failed", fc="provider_429"),
            row("a1", "review", verdict="changes_requested"), row("a1", "validation", verdict="pass"),
            row("a1", "validation", "failed", fc="evidence_missing"), row("a1", "spec_discussion")]
    got = insights.agent_rows(rows)
    assert [r["unix_user"] for r in got] == ["codex-ai01", "claude-ai01"]
    a1 = got[0]
    assert a1 == {"agent_id": "a1", "unix_user": "codex-ai01", "provider": "codex",
                  "dev": {"attempts": 3, "succeeded": 1}, "review": {"attempts": 1, "accept": 0},
                  "validation": {"attempts": 2, "pass": 1}, "failures": {"provider_429": 2, "evidence_missing": 1}}
    assert got[1]["failures"] == {}


# ================================================================ FIX-W6 (docs/dev/reviews/PM-R6.result.md)
# ---------------------------------------------------------------- PM6-R5 / review #1: CI reruns of the same candidate
def pipe(task: str, pipeline_id: str, status: str, minute: float) -> dict:
    return {"task_id": task, "pipeline_id": pipeline_id, "status": status, "at": at(minute)}


def test_pm6_r5_parse_pipeline_audit_result():
    # gitlab_flow.record_pipeline audits "<pipeline_id> <status> (<source>)" under action ci.pipeline
    assert insights.parse_pipeline_audit("1201 failed (webhook)") == ("1201", "failed")
    assert insights.parse_pipeline_audit("7 success (poll)") == ("7", "success")
    assert insights.parse_pipeline_audit("garbage") is None
    assert insights.parse_pipeline_audit("") is None


def test_pm6_r5_rerun_on_the_same_sha_keeps_the_overwritten_ended_pipeline():
    """#1 failed, then #2 of the same task and SHA succeeded and overwrote the ci_pipelines row: 1 failed of 2, not 0 of 1."""
    events = [pipe("t", "1", "running", 1), pipe("t", "1", "failed", 2), pipe("t", "2", "running", 3), pipe("t", "2", "success", 4)]
    current = [pipe("t", "2", "success", 4)]
    got = insights.ended_pipelines(events, current, at(0), at(10))
    assert sorted(got) == ["failed", "success"]
    assert insights.ci_failure_rate(got) == 0.5


def test_pm6_r5_rerun_still_running_does_not_hide_the_earlier_failure():
    events = [pipe("t", "1", "failed", 2), pipe("t", "2", "running", 3)]
    current = [pipe("t", "2", "running", 3)]
    assert insights.ended_pipelines(events, current, at(0), at(10)) == ["failed"]


def test_pm6_r5_one_outcome_per_pipeline_its_last_status_and_time_count():
    # a GitLab job retry turns a failed pipeline into success under the same id: counted once, with the last status
    events = [pipe("t", "1", "failed", 2), pipe("t", "1", "success", 5)]
    assert insights.ended_pipelines(events, [pipe("t", "1", "success", 5)], at(0), at(10)) == ["success"]
    # ended at the start (excluded) or after the end: not counted; at the end (included): counted
    assert insights.ended_pipelines([pipe("t", "1", "failed", 0)], [], at(0), at(10)) == []
    assert insights.ended_pipelines([pipe("t", "1", "failed", 11)], [], at(0), at(10)) == []
    assert insights.ended_pipelines([pipe("t", "1", "failed", 10)], [], at(0), at(10)) == ["failed"]
    # the same pipeline id on two tasks is two outcomes
    two = insights.ended_pipelines([pipe("a", "1", "failed", 2), pipe("b", "1", "success", 2)], [], at(0), at(10))
    assert sorted(two) == ["failed", "success"]


def test_pm6_r5_rows_without_audit_history_still_count_from_ci_pipelines():
    current = [pipe("old", "9", "failed", 3), pipe("old2", "10", "running", 3), pipe("old3", "11", "success", 20)]
    assert insights.ended_pipelines([], current, at(0), at(10)) == ["failed"]


# ---------------------------------------------------------------- PM6-R6 / review #5: days is an exact whitelist
@pytest.mark.parametrize("raw", ["²", "07", "030", " 7", "7 ", "+7", "٧"])
def test_pm6_r6_days_lookalikes_are_400_not_500(raw):
    with pytest.raises(ApiError) as e:
        insights.parse_days(raw)
    assert e.value.status == 400 and e.value.code == "validation_failed"


# ---------------------------------------------------------------- PM6-R8 (整合者決定, 待確認 1): each number its own denominator
def test_pm6_r8_every_number_is_null_only_when_its_own_source_has_no_sample():
    """R8 means: no source has a sample -> everything null. Pipelines without a done task still give a CI failure rate."""
    s = insights.summary([], ci_statuses=["failed", "success", "success"])
    assert s["done"] == 0
    assert s["lead_time_median_s"] is None and s["first_pass_rate"] is None and s["avg_dev_attempts"] is None
    assert s["ci_failure_rate"] == pytest.approx(1 / 3, abs=0.005)


# ---------------------------------------------------------------- 待確認 2: the whole report reads one snapshot
def test_pm6_insights_reads_in_one_read_only_repeatable_read_transaction(monkeypatch):
    """GET /insights sets REPEATABLE READ, READ ONLY before its first statement, so grants and every metric see one snapshot."""
    from contextlib import contextmanager

    from cc_engine.api import app as base
    from cc_engine.api import pm_insights
    from cc_engine.api.app import create_app
    from cc_engine.config import Settings
    from fastapi.testclient import TestClient

    log: list[str] = []

    class FakeConn:
        def execute(self, sql: str, params: object = None) -> None:
            log.append(" ".join(sql.split()).lower())

    @contextmanager
    def fake_tx(_dsn: str):  # type: ignore[no-untyped-def]
        yield FakeConn()

    def fake_user(conn: object, request: object) -> dict:
        log.append("user")
        return {"id": "u1", "username": "viewer"}

    def fake_compute(conn: object, user_id: object, pids: object, days: int) -> dict:
        log.append("compute")
        return {"ok": True}

    monkeypatch.setattr(pm_insights, "tx", fake_tx)
    monkeypatch.setattr(base, "_user", fake_user)
    monkeypatch.setattr(insights, "compute", fake_compute)
    cfg = Settings(db_dsn="postgresql://nobody@127.0.0.1:9/none", planka_url="", planka_api_key="", webhook_token="t" * 32, background=False)
    r = TestClient(create_app(cfg), raise_server_exceptions=False).get("/api/v1/insights?days=7")
    assert r.status_code == 200, r.text
    assert log[0] == "set transaction isolation level repeatable read, read only", log
    assert log.index("user") < log.index("compute")
