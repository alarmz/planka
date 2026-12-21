"""SPEC §3.2 card detail on the Planka card itself (v1 prototype): the card links to the Command Center task page and the
Engine leaves one short, deduplicated comment per stage result. TDD RED: cardnotes does not exist before GREEN."""
from __future__ import annotations

import pytest

TID = "11111111-1111-4111-8111-111111111111"
LINK = f"http://127.0.0.1:47210/projects/p/tasks/{TID}"
SHA = "a" * 40
SHA2 = "b" * 40


def cn():
    from cc_engine.adapters.planka import cardnotes
    return cardnotes


def ev(frm: str, to: str, **kw) -> dict:
    return {"event_id": "e-1", "payload": {"from": frm, "to": to, "actor": kw.pop("actor", "runner:x"), **kw}}


# ------------------------------------------------------------------ description
def test_description_keeps_the_marker_first_and_links_the_task_page():
    d = cn().description(TID, LINK)
    assert d.splitlines()[0] == f"cc-task:{TID}"
    assert LINK in d


def test_description_without_a_public_url_is_just_the_marker():
    assert cn().description(TID, None) == f"cc-task:{TID}"


@pytest.mark.parametrize("desc", [f"cc-task:{TID}", f"cc-task:{TID}\n\n[x]({LINK})", f"  cc-task:{TID}  \nmore"])
def test_marked_recognises_old_and_new_descriptions(desc):
    assert cn().is_marked(desc, TID)


@pytest.mark.parametrize("desc", ["", None, "cc-task:other", f"note\ncc-task:{TID}", f"cc-task:{TID}x"])
def test_marked_rejects_other_cards(desc):
    assert not cn().is_marked(desc, TID)


# ------------------------------------------------------------------ stage notes
def test_dev_done_names_the_candidate():
    t = cn().note(ev("RUNNING", "REVIEW_QUEUED"), {"candidate_sha": SHA}, LINK)
    assert "開發完成" in t and SHA[:12] in t and LINK in t and "cc-event:e-1" in t


def test_review_accept_and_changes():
    ok = cn().note(ev("REVIEWING", "VALIDATION_QUEUED"), {"review": {"verdict": "accept", "findings": []}}, LINK)
    assert "審查通過" in ok
    ch = cn().note(ev("REVIEWING", "READY", reason="review_changes_requested"),
                   {"review": {"verdict": "changes_requested", "findings": [{"severity": "major", "title": "missing test"}]}}, LINK)
    assert "審查要求修改" in ch and "missing test" in ch


def test_validation_pass_waits_for_the_owner_and_fail_lists_findings():
    ok = cn().note(ev("VALIDATING", "MERGE_PENDING"), {}, LINK)
    assert "驗證通過" in ok and "核准合併" in ok
    bad = cn().note(ev("VALIDATING", "READY", reason="test_failure"),
                    {"validation": {"verdict": "fail", "findings": [{"severity": "major", "title": "E2E assertion failed"}]}}, LINK)
    assert "驗證失敗" in bad and "E2E assertion failed" in bad


def test_done_names_the_merged_commit_and_smoke():
    t = cn().note(ev("MERGE_PENDING", "DONE"), {"merge_result": {"merged": True, "merged_sha": SHA2, "smoke": {"status": "pass"}}}, LINK)
    assert "已合併" in t and SHA2[:12] in t and "smoke 通過" in t


def test_attention_and_cancel_say_why_and_who():
    a = cn().note(ev("RUNNING", "NEEDS_ATTENTION", reason="git_conflict"), {}, LINK)
    assert "需要處理" in a and "git_conflict" in a
    c = cn().note(ev("REVIEW_QUEUED", "CANCELED", actor="user:op"), {}, LINK)
    assert "已取消" in c and "user:op" in c


@pytest.mark.parametrize(("frm", "to"), [("DRAFT", "WAIT_APPROVAL"), ("READY", "LEASED"), ("LEASED", "RUNNING"),
                                          ("REVIEW_QUEUED", "REVIEWING"), ("HOLD", "READY")])
def test_bookkeeping_transitions_leave_no_comment(frm, to):
    assert cn().note(ev(frm, to), {}, LINK) is None


def test_notes_stay_short_even_with_many_findings():
    many = [{"severity": "minor", "title": "x" * 300} for _ in range(50)]
    t = cn().note(ev("REVIEWING", "READY"), {"review": {"verdict": "changes_requested", "findings": many}}, LINK)
    assert len(t) <= 2000


def test_already_posted_is_found_by_the_event_marker():
    comments = [{"text": "hello"}, {"text": "審查通過\n\ncc-event:e-1"}]
    assert cn().already_posted(comments, "e-1") and not cn().already_posted(comments, "e-2")


def test_question_attention_notes():
    assert cn().note(ev("RUNNING", "NEEDS_ATTENTION", reason="question"), {}, LINK) is None
    assert cn().note(ev("RUNNING", "NEEDS_ATTENTION", reason="question_limit"), {}, None) == (
        "**需要處理**：問題過多，請檢查規格\n\ncc-event:e-1"
    )


def test_untrusted_markdown():
    value = r"![a](https://evil.invalid) `<x>` www.evil.invalid"
    q = {"id": "q", "kind": "single", "requires_owner": False, "prompt": value,
         "options": [{"key": "1", "label": value}], "answer": {"selected": [], "text": value}}
    for note, count in [(cn().question_note("e", q, LINK), 2), (cn().answered_note("e", q, LINK), 1)]:
        assert note.count(r"\!\[a\]\(") == count
        assert note.count(r"\`\<x\>\`") == count
        assert "https://" not in note and "www." not in note
        assert LINK in note
