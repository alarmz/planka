"""ADR-0028 §2: every state has exactly one place, so a new state cannot silently vanish from the board or the reports."""
from cc_engine.domain import stages
from cc_engine.domain.state_machine import STATES


def test_every_state_is_in_the_flow_order_once():
    assert sorted(stages.FLOW_ORDER) == sorted(STATES) and len(set(stages.FLOW_ORDER)) == len(stages.FLOW_ORDER)


def test_every_state_is_a_stage_an_alert_or_hidden_and_only_one_of_them():
    placed = [s for _k, _l, states in stages.STAGES for s in states] + list(stages.ALERT_STATES) + list(stages.HIDDEN_STATES)
    assert sorted(placed) == sorted(STATES)
