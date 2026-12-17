"""Question payload and answer rules (ADR-0020)."""
import pytest
from cc_engine.domain.questions import validate_answer, validate_payload


@pytest.mark.parametrize("kind", ["single", "multi", "text"])
def test_accepts_supported_question_kinds(kind):
    options = [] if kind == "text" else [{"key": "1", "label": "One"}, {"key": "2", "label": "Two"}]
    assert validate_payload({"kind": kind, "prompt": "Which approach?", "options": options}) == []


def choices(count=3):
    return [{"key": str(i), "label": f"Choice {i}"} for i in range(1, count + 1)]


@pytest.mark.parametrize(("count", "valid"), [(1, False), (2, True), (8, True), (9, False)])
def test_choice_option_count(count, valid):
    assert (validate_payload({"kind": "multi", "prompt": "Select", "options": choices(count)}) == []) is valid


@pytest.mark.parametrize("keys", [("2", "1"), ("1", "1"), ("1", "3"), (1, "2")])
def test_option_keys_are_consecutive_strings(keys):
    options = [{"key": key, "label": "Option"} for key in keys]
    assert validate_payload({"kind": "single", "prompt": "Select", "options": options})


@pytest.mark.parametrize(("size", "valid"), [(0, False), (1, True), (1000, True), (1001, False)])
def test_prompt_length(size, valid):
    assert (validate_payload({"kind": "text", "prompt": "字" * size}) == []) is valid


@pytest.mark.parametrize(("kind", "minimum", "maximum", "valid"), [
    ("single", 1, 1, True), ("single", 1, 2, False), ("single", 0, 1, False),
    ("multi", 1, 3, True), ("multi", 3, 3, True), ("multi", 2, 1, False), ("multi", 0, 3, False),
    ("multi", 1, 4, False), ("multi", True, 2, False), ("multi", 1, 2.0, False),
    ("text", 0, 0, True), ("text", 0, 1, False),
])
def test_selection_bounds(kind, minimum, maximum, valid):
    payload = {"kind": kind, "prompt": "Select", "options": choices() if kind != "text" else [],
               "min_select": minimum, "max_select": maximum}
    assert (validate_payload(payload) == []) is valid


@pytest.mark.parametrize(("kind", "selected", "text", "valid"), [
    ("single", ["1"], None, True), ("single", [], None, False), ("single", ["1", "2"], None, False),
    ("single", ["4"], None, False), ("single", [1], None, False),
    ("multi", ["3", "1"], "context", True), ("multi", ["1", "1"], None, False),
    ("multi", ["1"], None, False), ("multi", ["1", "2", "3"], None, False), ("multi", ["1", "9"], None, False),
    ("text", [], "details", True), ("text", [], " \n ", False), ("text", [], None, False), ("text", ["1"], "details", False),
])
def test_answers_respect_question_rules(kind, selected, text, valid):
    bounds = {"single": (1, 1), "multi": (2, 2), "text": (0, 0)}
    lo, hi = bounds[kind]
    question = {"kind": kind, "options": [] if kind == "text" else choices(), "min_select": lo, "max_select": hi}
    assert (validate_answer(question, selected, text) == []) is valid
