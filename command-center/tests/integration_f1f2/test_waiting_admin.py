"""board-add-waiting --create: the 等待處理 list is added to an existing board by the admin tool (ADR-0020, owner decision #3)."""
from __future__ import annotations

import subprocess
import uuid

from cc_testkit.dbq import query
from cc_testkit.stack import Stack, admin


def _lists(planka, board_id):
    result = planka.get(f"/api/boards/{board_id}")
    assert result.status == 200, result.status
    return [lst for lst in result.body["included"]["lists"] if lst["type"] == "active"]


def test_create_adds_one_waiting_list_between_running_and_review_and_is_idempotent():
    stack = Stack()
    planka = stack.planka()
    binding = stack.seed_board(f"IT-WA-{uuid.uuid4().hex[:12]}")
    project_id, board_id = binding["project_id"], binding["board"]["id"]

    first = admin("board-add-waiting", "--project-id", project_id, "--create")

    lists = {lst["id"]: lst for lst in _lists(planka, board_id)}
    created = lists[first["list_id"]]
    assert created["name"] == "等待處理"
    mapping = query("select list_mapping from engine.board_bindings where project_id = %s", [project_id])[0]["list_mapping"]
    assert mapping["waiting"] == first["list_id"]
    assert lists[mapping["running"]]["position"] < created["position"] < lists[mapping["review"]]["position"]
    assert first["created"] is True

    again = admin("board-add-waiting", "--project-id", project_id, "--create")
    assert (again["list_id"], again["created"]) == (first["list_id"], False)
    assert [lst["name"] for lst in _lists(planka, board_id)].count("等待處理") == 1


def test_create_reuses_an_unmapped_list_with_the_same_name():
    stack = Stack()
    planka = stack.planka()
    binding = stack.seed_board(f"IT-WA-{uuid.uuid4().hex[:12]}")
    project_id, board_id = binding["project_id"], binding["board"]["id"]
    made = planka.post(f"/api/boards/{board_id}/lists", {"type": "active", "name": "等待處理", "position": 65536 * 9})
    assert made.status in (200, 201), made.status

    result = admin("board-add-waiting", "--project-id", project_id, "--create")

    assert (result["list_id"], result["created"]) == (made.body["item"]["id"], False)
    assert [lst["name"] for lst in _lists(planka, board_id)].count("等待處理") == 1


def test_list_id_and_create_are_mutually_exclusive():
    binding = Stack().seed_board(f"IT-WA-{uuid.uuid4().hex[:12]}")
    try:
        admin("board-add-waiting", "--project-id", binding["project_id"], "--list-id", "1", "--create")
    except (AssertionError, subprocess.CalledProcessError, RuntimeError):
        return
    raise AssertionError("the tool accepted --list-id together with --create")
