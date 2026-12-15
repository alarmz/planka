"""S2 scheduling/retry policy as pure functions (ADR-0011 §5, §7; SPEC §5, §5.2). TDD RED until cc_engine.scheduler.policy exists."""
from __future__ import annotations

import importlib

import pytest


class _Lazy:  # import at use: a missing module fails each test (RED) instead of aborting collection of the whole unit suite
    def __getattr__(self, name: str):
        return getattr(importlib.import_module("cc_engine.scheduler.policy"), name)


policy = _Lazy()


@pytest.mark.parametrize(("prio", "waited", "eff"), [
    (2, 0, 2), (2, 299, 2), (2, 300, 1), (4, 1199, 1), (4, 1200, 0), (4, 99999, 0), (0, 5000, 0), (3, -10, 3),
])
def test_effective_priority_ages_one_level_per_5_minutes(prio, waited, eff):
    assert policy.effective_priority(prio, waited) == eff


@pytest.mark.parametrize(("n", "retry_after", "base"), [
    (1, None, 30), (2, None, 120), (3, None, 300), (4, None, 300),   # 30/120/300 s, capped at the last step
    (1, 45, 45), (2, 45, 120), (1, 600, 600), (3, 10, 300),           # Retry-After wins only when longer
])
@pytest.mark.parametrize("jitter", [0.0, 0.05, 0.1])
def test_backoff_respects_retry_after_and_bounded_jitter(n, retry_after, base, jitter):
    assert policy.backoff_s(n, retry_after, jitter) == pytest.approx(base * (1 + jitter))


@pytest.mark.parametrize("bad", [-0.01, 0.11, 1.0])
def test_backoff_rejects_jitter_outside_0_to_10_percent(bad):
    with pytest.raises(ValueError):
        policy.backoff_s(1, None, bad)


def test_backoff_rejects_non_positive_attempt_numbers():
    with pytest.raises(ValueError):
        policy.backoff_s(0, None, 0.0)


@pytest.mark.parametrize(("fc", "used", "budget", "task", "agent", "backoff"), [
    ("provider_429", 1, 3, "READY", None, True),
    ("transient_network", 2, 3, "READY", None, True),
    ("provider_5xx", 1, 3, "READY", None, True),
    ("provider_429", 3, 3, "NEEDS_ATTENTION", None, False),           # budget exhausted
    ("no_progress", 1, 2, "READY", None, False),                     # stopped stuck run: retry at once
    ("no_progress", 2, 2, "NEEDS_ATTENTION", None, False),
    ("lease_lost", 1, 3, "READY", None, False),                      # re-run once the old worker confirmed it stopped
    ("auth_required", 1, 3, "NEEDS_ATTENTION", "auth_required", False),  # never blind-retry, isolate identity
    ("permission_denied", 1, 3, "NEEDS_ATTENTION", "auth_required", False),
    ("quota_exhausted", 1, 3, "NEEDS_ATTENTION", "auth_required", False),
    ("deadline_exceeded", 1, 3, "NEEDS_ATTENTION", None, False),
    ("evidence_missing", 1, 3, "NEEDS_ATTENTION", None, False),
    ("unknown_side_effect", 1, 3, "NEEDS_ATTENTION", None, False),
    ("something_new", 1, 3, "NEEDS_ATTENTION", None, False),         # unknown classes fail closed
])
def test_retry_decision_table(fc, used, budget, task, agent, backoff):
    d = policy.retry_decision(fc, used, budget)
    assert (d.task_state, d.agent_state, d.backoff) == (task, agent, backoff)


def test_retry_decision_marks_budget_exhaustion_for_an_attention():
    assert policy.retry_decision("provider_429", 3, 3).attention == "retry_budget_exhausted"
    assert policy.retry_decision("provider_429", 1, 3).attention is None
    assert policy.retry_decision("auth_required", 1, 3).attention == "auth_required"


@pytest.mark.parametrize("reason", ["capability_unavailable", "pinned_agent_unavailable", "project_concurrency_limit", "retry_backoff",
                                    "no_idle_agent"])
def test_wait_reasons_are_the_contract_values(reason):
    assert reason in policy.WAIT_REASONS


# ---- internal review E4 (SPEC §5.2): review/validation stages get at most 2 infra retries, in their own queue
@pytest.mark.parametrize("fc", ["transient_network", "provider_429", "provider_5xx", "lease_lost", "no_progress"])
def test_stage_infra_failure_requeues_the_stage(fc):
    from cc_engine.scheduler import policy
    d = policy.stage_retry_decision(fc, "review", infra_failures_before=0)
    assert d.task_state == "REVIEW_QUEUED" and d.attention is None
    d = policy.stage_retry_decision(fc, "validation", infra_failures_before=1)
    assert d.task_state == "VALIDATION_QUEUED"


def test_stage_infra_retries_stop_after_two():
    from cc_engine.scheduler import policy
    d = policy.stage_retry_decision("transient_network", "review", infra_failures_before=2)
    assert d.task_state == "NEEDS_ATTENTION" and d.attention == "stage_retry_exhausted"


def test_stage_auth_failure_isolates_the_identity_and_requeues():
    from cc_engine.scheduler import policy
    d = policy.stage_retry_decision("auth_required", "validation", infra_failures_before=0)
    assert d.task_state == "VALIDATION_QUEUED" and d.agent_state == "auth_required" and d.attention == "auth_required"


@pytest.mark.parametrize("fc", [None, "unknown_side_effect", "workspace_error", "evidence_missing"])
def test_stage_other_failures_go_to_a_human(fc):
    from cc_engine.scheduler import policy
    assert policy.stage_retry_decision(fc, "review", infra_failures_before=0).task_state == "NEEDS_ATTENTION"
