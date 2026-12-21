import pytest
from cc_engine.adapters.planka.sync import projected_list


@pytest.mark.parametrize("has_waiting, expected", [(False, "review"), (True, "waiting")])
def test_attention_uses_waiting_only_on_boards_that_have_it(has_waiting, expected):
    lists = {"backlog": "1", "ready": "2", "running": "3", "review": "4", "done": "5"}
    if has_waiting:
        lists["waiting"] = "6"
    assert projected_list("NEEDS_ATTENTION", lists) == expected
    assert projected_list("REVIEW_QUEUED", lists) == "review"


@pytest.mark.parametrize("mapping", ["[]", "null", "{", '{"waiting":"6"}'])
def test_bind_board_rejects_invalid_mapping_before_contacting_planka(mapping):
    from cc_engine.admin import main

    assert main(["bind-board", "--planka-board-id", "10", "--list-mapping", mapping]) == 2


def test_board_add_waiting_rejects_list_on_another_board(monkeypatch, capsys):
    from contextlib import nullcontext
    from types import SimpleNamespace

    from cc_engine import admin

    def read_binding(sql, params):
        assert sql.lstrip().startswith("select")
        return SimpleNamespace(fetchone=lambda: {"board_id": "10"})

    def board(board_id):
        assert board_id == "10"
        return {"included": {"lists": [{"id": "6"}]}}

    monkeypatch.setattr(admin, "tx", lambda _: nullcontext(SimpleNamespace(execute=read_binding)))
    monkeypatch.setattr(admin, "dsn", lambda: "")
    monkeypatch.setattr(admin, "planka_admin", lambda: SimpleNamespace(board=board))
    project = "00000000-0000-0000-0000-000000000001"
    assert admin.main(["board-add-waiting", "--project-id", project, "--list-id", "7"]) == 2
    assert "outside the board" in capsys.readouterr().err


@pytest.mark.parametrize(
    "state, dragged_to, restored_to",
    [("NEEDS_ATTENTION", "2", "6"), ("RUNNING", "6", "3"), ("NEEDS_ATTENTION", "5", "6")],
)
def test_webhook_restores_cards_dragged_into_or_out_of_waiting(monkeypatch, state, dragged_to, restored_to):
    from contextlib import nullcontext
    from types import SimpleNamespace

    from cc_engine.adapters.planka import sync

    lists = {"backlog": "1", "ready": "2", "running": "3", "review": "4", "done": "5", "waiting": "6"}
    task = {"id": "task", "state": state, "list_mapping": lists}
    monkeypatch.setattr(sync, "tx", lambda _: nullcontext(SimpleNamespace(execute=lambda *_: SimpleNamespace(fetchone=lambda: task))))
    moves, notes = [], []
    planka = SimpleNamespace(
        me=lambda: {"id": "99"},
        card=lambda _: {"id": "10", "listId": dragged_to},
        move_card=lambda *move: moves.append(move),
        comment=lambda *note: notes.append(note),
    )
    body = {"event": "cardUpdate", "user": {"id": "90"}, "data": {"item": {"id": "10", "listId": dragged_to}},
            "prevData": {"item": {"listId": restored_to}}}
    expected = "rejected_done" if dragged_to == "5" else "reprojected"
    assert sync.PlankaSync("unused", planka).handle_delivery("key", body) == expected
    assert moves == [("10", restored_to)]
    assert len(notes) == 1 and notes[0][0] == "10" and "已移回" in notes[0][1]
    if restored_to == "6":
        assert "已移回 等待處理" in notes[0][1] and "Waiting" not in notes[0][1]


@pytest.mark.parametrize("destination", ["4", "5"])
def test_reconcile_restores_silently_except_out_of_done(monkeypatch, destination):
    from contextlib import nullcontext
    from types import SimpleNamespace

    from cc_engine.adapters.planka import sync

    binding = {"project_id": "p", "board_id": "b", "list_mapping": {"review": "4", "done": "5", "waiting": "6"}}
    task = {"project_id": "p", "id": "t", "planka_card_id": "c", "state": "NEEDS_ATTENTION", "card_state": "active"}
    card = {"id": "c", "listId": destination}

    def execute(sql, *_):
        return SimpleNamespace(fetchall=lambda: [binding if "select project_id" in sql else task], fetchone=lambda: task)

    monkeypatch.setattr(sync, "tx", lambda _: nullcontext(SimpleNamespace(execute=execute)))
    moves, notes = [], []
    pk = SimpleNamespace(board=lambda _: {"included": {"cards": [card]}}, card=lambda _: card,
                         move_card=lambda *args: moves.append(args), comment=lambda *args: notes.append(args))
    assert sync.PlankaSync("", pk).reconcile()["restored"] == 1
    assert moves == [("c", "6")]
    if destination == "5":  # only a person puts an unfinished card in Done: the refusal is explained even when reconcile is first (R6-N1, FR-C1-005)
        assert len(notes) == 1 and notes[0][0] == "c" and "不能移到 Done" in notes[0][1]
    else:
        assert notes == []
