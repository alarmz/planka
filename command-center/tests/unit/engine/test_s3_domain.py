"""S3 pure domain logic (ADR-0012): DAG checks, critical path, progress, spec digest and proposal validation, attachment
hardening. TDD RED: these modules do not exist before the S3 GREEN phase; imports are lazy so collection never aborts."""
from __future__ import annotations

import pytest


def dag():
    from cc_engine.domain import dag as m
    return m


def att():
    from cc_engine.domain import attachments as m
    return m


def specs():
    from cc_engine.domain import specs as m
    return m


# ------------------------------------------------------------------ DAG
def test_find_cycle_none_on_a_chain():
    assert dag().find_cycle([("B", "A"), ("C", "B")]) is None


@pytest.mark.parametrize("edges", [[("A", "B"), ("B", "A")], [("A", "C"), ("B", "A"), ("C", "B")], [("A", "A")]])
def test_find_cycle_reports_a_cycle(edges):
    cyc = dag().find_cycle(edges)
    assert cyc and len(set(cyc)) >= 1


def test_would_cycle_checks_a_new_edge_against_the_graph():
    edges = [("B", "A"), ("C", "B")]  # (task, prerequisite): C needs B needs A
    assert dag().would_cycle(edges, task="A", prerequisites=["C"]) is True
    assert dag().would_cycle(edges, task="C", prerequisites=["A"]) is False


def test_critical_path_is_the_longest_unfinished_chain():
    nodes = {"A": "DONE", "B": "READY", "C": "BLOCKED", "D": "READY"}
    edges = [("B", "A"), ("C", "B")]
    assert dag().critical_path(nodes, edges) == ["B", "C"]


def test_critical_path_empty_when_all_done():
    assert dag().critical_path({"A": "DONE"}, []) == []


def test_progress_excludes_parents_and_canceled_and_is_none_on_empty_scope():
    tasks = [{"id": "p", "state": "READY", "approved": True, "parent": None},
             {"id": "a", "state": "DONE", "approved": True, "parent": "p"},
             {"id": "b", "state": "READY", "approved": True, "parent": "p"},
             {"id": "c", "state": "CANCELED", "approved": True, "parent": None},
             {"id": "d", "state": "DONE", "approved": False, "parent": None}]
    assert dag().progress(tasks) == (1, 2)
    assert dag().progress([]) == (0, 0)
    assert dag().progress_ratio(0, 0) is None
    assert dag().progress_ratio(1, 2) == 0.5


# ------------------------------------------------------------------ specs / proposal
def test_content_digest_binds_content_attachments_and_proposal():
    d = specs().content_digest
    base = d("# spec", ["aa", "bb"], {"tasks": []})
    assert base == d("# spec", ["bb", "aa"], {"tasks": []})  # attachment order is not content
    assert base != d("# spec!", ["aa", "bb"], {"tasks": []})
    assert base != d("# spec", ["aa"], {"tasks": []})
    assert base != d("# spec", ["aa", "bb"], {"tasks": [{"key": "A"}]})
    assert len(base) == 64


GOOD = {"tasks": [{"key": "A", "title": "a", "capability": "dev", "priority": 1, "requirement_ids": [], "depends_on": []},
                  {"key": "B", "title": "b", "capability": "dev", "priority": 2, "requirement_ids": ["R"], "depends_on": ["A"]}]}


def test_proposal_shape_accepts_a_good_proposal_and_rejects_junk():
    assert specs().proposal_shape_errors(GOOD) == []
    assert specs().proposal_shape_errors({"tasks": [{"key": "A"}]})
    assert specs().proposal_shape_errors({"tasks": "x"})
    assert specs().proposal_shape_errors({"tasks": [], "extra": 1})


@pytest.mark.parametrize(("proposal", "reason"), [
    ({"tasks": [{**GOOD["tasks"][0], "depends_on": ["A"]}]}, "self_dependency"),
    ({"tasks": [GOOD["tasks"][0], {**GOOD["tasks"][1], "depends_on": ["NOPE"]}]}, "unknown_key"),
    ({"tasks": [GOOD["tasks"][0], {**GOOD["tasks"][0]}]}, "duplicate_key"),
    ({"tasks": [{**GOOD["tasks"][0], "depends_on": ["B"]}, GOOD["tasks"][1]]}, "cycle"),
    ({"tasks": [{**GOOD["tasks"][0], "capability": "root"}]}, "capability"),
    ({"tasks": [{**GOOD["tasks"][0], "key": f"K{i}", "depends_on": []} for i in range(51)]}, "too_many"),
])
def test_proposal_semantics_fail_closed(proposal, reason):
    errs = specs().proposal_semantic_errors(proposal, allowed_capabilities={"dev"})
    assert any(e["reason"] == reason for e in errs), errs


def test_proposal_semantics_ok():
    assert specs().proposal_semantic_errors(GOOD, allowed_capabilities={"dev"}) == []


# ------------------------------------------------------------------ attachments
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


@pytest.mark.parametrize(("raw", "safe"), [
    ("../../etc/passwd", "passwd"), ("..\\..\\boot.ini", "boot.ini"), ("<script>alert(1)</script>.png", "scriptalert(1)script.png"),
    (".hidden", "hidden"), ("a\x00b\x1fc.txt", "abc.txt"), ("", "attachment"), ("x" * 300 + ".png", "x" * 116 + ".png"),
])
def test_sanitize_filename(raw, safe):
    assert att().sanitize_filename(raw) == safe


@pytest.mark.parametrize(("data", "declared", "kind"), [
    (PNG, "image/png", "image/png"), (b"\xff\xd8\xff\xe0" + b"\x00" * 8, "image/jpeg", "image/jpeg"),
    (b"%PDF-1.7\n", "application/pdf", "application/pdf"), ("# 標題\n內容".encode(), "text/markdown", "text/markdown"),
])
def test_sniff_accepts_matching_types(data, declared, kind):
    assert att().sniff(data, declared) == kind


@pytest.mark.parametrize(("data", "declared"), [
    (b"<html><script>alert(1)</script></html>", "image/png"), (b"<svg onload=alert(1)>", "image/svg+xml"),
    (b"<!doctype html><p>x", "text/html"), (b"MZ\x90\x00", "application/octet-stream"), (PNG, "text/plain"), (b"\xff\xfe\x00bad", "text/plain"),
])
def test_sniff_rejects_mismatch_and_dangerous_types(data, declared):
    with pytest.raises(att().AttachmentRejected):
        att().sniff(data, declared)


@pytest.mark.parametrize("text", ["token glpat-abcdefghijklmnopqrst", "key sk-ant-api03-xxxxxxxxxxxxxxxxxxxx", "ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                                  "AKIAABCDEFGHIJKLMNOP", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc"])
def test_secret_scan_flags_token_patterns(text):
    assert att().secret_scan(text.encode()) is True


def test_secret_scan_clean_text():
    assert att().secret_scan("一般的規格討論，沒有秘密。".encode()) is False
