"""F1/F2 regressions using the isolated Engine and Planka stack, outside the acceptance catalog."""
from __future__ import annotations

import json
import secrets
import time
import uuid

import pytest
from cc_testkit.dbq import query
from cc_testkit.fleet import RunnerIdentity, command, held_task, now_iso, register
from cc_testkit.http import Client
from cc_testkit.stack import ROOT, Stack, admin, idem

COMMENT_FIXTURE = ROOT / "tests" / "fixtures" / "planka_webhooks" / "commentCreate-card-command.json"


def _wait(read, ready=bool):
    deadline = time.monotonic() + 30
    value = None
    while time.monotonic() < deadline:
        value = read()
        if ready(value):
            return value
        time.sleep(0.5)
    raise AssertionError(f"expected state did not appear: {value}")


def _item(response):
    assert response.status in (200, 201), response.status
    return response.body["item"]


def _task(op, tid):
    result = op.get(f"/api/v1/tasks/{tid}")
    assert result.status == 200, result.status
    return result.body


def _marker_comments(planka, card_id, marker):
    result = planka.get(f"/api/cards/{card_id}/comments")
    assert result.status == 200, result.status
    return [c for c in result.body["items"] if c["text"].splitlines()[-1:] == [marker]]


def _event(card_id, author, text="/cc answer 2"):
    body = json.loads(COMMENT_FIXTURE.read_text())
    comment_id = str(10**18 + uuid.uuid4().int % 10**18)
    body["data"]["item"].update({"id": comment_id, "cardId": card_id, "userId": author, "text": text})
    body["user"]["id"] = author
    # The worker must use the current card, not the snapshot in 'included'.
    return body


def _send(stack, body):
    result = stack.webhook(json.dumps(body).encode())
    assert result.status == 202, result.status
    return result.body


def _processed(comment_id):
    rows = query("""select processed_at, outcome from engine.inbox
                    where source = 'planka' and event = 'commentCreate' and payload #>> '{data,item,id}' = %s""", [comment_id])
    return rows if rows and all(row["processed_at"] is not None for row in rows) else None


def _posted(planka, card_id, text):
    return _item(planka.post(f"/api/cards/{card_id}/comments", {"text": text}))


def _delivery_outcome(body):
    rows = _wait(lambda: query("""select outcome from engine.inbox where source = 'planka'
                                  and payload = %s::jsonb and processed_at is not null""", [json.dumps(body)]))
    assert len(rows) == 1
    return rows[0]["outcome"]


def _reply(stack, planka, card_id, author, text="/cc answer 2", *, writer=None):
    source = _posted(writer or planka, card_id, text)
    body = _event(card_id, author, text)
    comment_id = body["data"]["item"]["id"] = source["id"]
    _send(stack, body)
    reply = _wait(lambda: _marker_comments(planka, card_id, f"cc-reply:{comment_id}"))
    assert len(reply) == 1
    return body, reply[0]["text"]


@pytest.fixture
def setup(tmp_path):
    stack = Stack()
    planka = stack.planka()
    op = stack.engine_as("operator")
    operator_author = _item(planka.get("/api/users/me"))["id"]  # env-up links this author to the test operator.
    binding = stack.seed_board(f"IT-P2-{uuid.uuid4().hex[:12]}")
    project_id = binding["project_id"]
    admin("repo-bind", "--project-id", project_id)
    runner = RunnerIdentity(stack, register(tmp_path, "codex-ai02", [project_id]))
    return stack, planka, op, operator_author, binding, runner


def _ask(setup, *, requires_owner=False):
    _, planka, op, _, binding, runner = setup
    task = held_task(op, binding["project_id"], "卡片問答")
    tid = task["id"]
    assert command(op, tid, "ready").status == 200
    claim = _wait(runner.claim)
    runner.ack(claim)
    aid, epoch = claim["attempt_id"], claim["epoch"]
    question = {"kind": "single", "prompt": "應採用哪一種方案？", "options": [{"key": "1", "label": "甲"}, {"key": "2", "label": "乙"}],
                "min_select": 1, "max_select": 1, "requires_owner": requires_owner}
    fence = claim["fencing_token"]
    event = {"attempt_id": aid, "epoch": epoch, "seq": 1, "kind": "question", "at": now_iso(), "raw_ref": f"raw:{aid}:1", "data": question}
    reply = runner.c.post(f"/api/v1/attempts/{aid}/events", {"fencing_token": fence, "events": [event]})
    assert reply.status == 202, reply.body
    reply = runner.c.post(f"/api/v1/attempts/{aid}/finish",
                          {"epoch": epoch, "fencing_token": fence, "exit_code": 0, "head_sha": None, "tree_clear": True, "outcome": "needs_input"},
                          headers={"Idempotency-Key": idem()})
    assert reply.status == 200, reply.body
    task = _wait(lambda: _task(op, tid), lambda row: row["state"] == "NEEDS_ATTENTION" and row["planka_card_id"])
    question_id = task["open_question_id"]
    card_id = task["planka_card_id"]
    notes = _wait(lambda: _marker_comments(planka, card_id, f"cc-question:{question_id}"))
    assert len(notes) == 1
    note = notes[0]
    assert all(part in note["text"] for part in (question["prompt"], "1. 甲", "2. 乙", "/cc answer 2", f"/tasks/{tid}", "cc-event:"))
    _wait(lambda: query("select planka_comment_id from engine.task_questions where id = %s", [question_id])[0]["planka_comment_id"],
          lambda stored: stored == note["id"])
    return tid, card_id, question_id


def _questions(op, tid):
    result = op.get(f"/api/v1/tasks/{tid}/questions")
    assert result.status == 200, result.status
    return result.body["items"]


def test_card_answer_survives_redelivery_and_moves_out_of_waiting(setup):
    stack, planka, op, author, binding, _ = setup
    tid, card_id, qid = _ask(setup)

    def card():
        return _item(planka.get(f"/api/cards/{card_id}"))

    _wait(card, lambda item: item["listId"] == binding["lists"]["review"])

    board_id = binding["board"]["id"]
    waiting = _item(planka.post(f"/api/boards/{board_id}/lists", {"type": "active", "name": "等待處理", "position": 393216}))["id"]
    args = ("board-add-waiting", "--project-id", binding["project_id"], "--list-id", waiting)
    assert admin(*args) == admin(*args)
    changes = query("select action from engine.audit where action = 'board.add_waiting' and object = %s", [f"board:{board_id}"])
    assert len(changes) == 1
    _wait(card, lambda item: item["listId"] == waiting)
    assert not any("已移回" in c["text"] for c in planka.get(f"/api/cards/{card_id}/comments").body["items"])
    assert planka.req("PATCH", f"/api/cards/{card_id}", {"listId": binding["lists"]["running"], "position": 65536}).status == 200
    _wait(card, lambda item: item["listId"] == waiting)

    body, result = _reply(stack, planka, card_id, author)
    assert "已回答問題：應採用哪一種方案？ → 2" in result
    task = _wait(lambda: _task(op, tid), lambda row: row["state"] == "READY")
    assert task["open_question_id"] is None
    _wait(card, lambda item: item["listId"] == binding["lists"]["ready"])
    records = _questions(op, tid)
    assert [(q["id"], q["state"], q["answer"]["selected"]) for q in records] == [(qid, "answered", ["2"])]
    comments = _wait(lambda: planka.get(f"/api/cards/{card_id}/comments").body["items"],
                     lambda rows: any(row["text"].startswith("已回答：2") for row in rows))
    assert any(f"（由 {stack.env['CC_OPERATOR_USERNAME']}）" in c["text"] for c in comments if c["text"].startswith("已回答：2"))

    assert _send(stack, body)["duplicate"]
    body["data"]["included"] = {}  # Same comment id, different transport payload.
    _send(stack, body)
    cid = body["data"]["item"]["id"]
    _wait(lambda: _processed(cid))
    assert len(_marker_comments(planka, card_id, f"cc-reply:{cid}")) == 1
    assert len(_marker_comments(planka, card_id, f"cc-question:{qid}")) == 1
    assert _task(op, tid)["version"] == task["version"]

    _, result = _reply(stack, planka, card_id, author)
    assert "目前沒有待回答的問題" in result


def test_card_answer_refuses_unmapped_viewer_nonmember_and_invalid_selection(setup):
    stack, planka, op, author, binding, _ = setup
    tid, card_id, qid = _ask(setup)

    username = f"p2{uuid.uuid4().hex[:12]}"
    password = secrets.token_urlsafe(24) + "Aa1!"
    viewer = _item(planka.post("/api/users", {"email": f"{username}@cc-test.invalid", "username": username, "name": "P2 viewer",
                                            "password": password, "role": "boardUser"}))
    _item(planka.post(f"/api/boards/{binding['board']['id']}/board-memberships", {"userId": viewer["id"], "role": "editor"}))
    client = Client(planka.base)
    login = client.post("/api/access-tokens", {"emailOrUsername": username, "password": password})
    if login.status == 403 and "pendingToken" in login.body:
        terms = _item(client.get("/api/terms"))
        login = client.post("/api/access-tokens/accept-terms", {"pendingToken": login.body["pendingToken"], "signature": terms["signature"]})
    writer = Client(planka.base, bearer=_item(login))
    # The webhook claims to be the operator, but the real commenter is unmapped.
    forged, result = _reply(stack, planka, card_id, author, writer=writer)
    assert "帳號尚未對應" in result
    assert _delivery_outcome(forged) in ("comment_replied", "comment_duplicate")
    assert _task(op, tid)["open_question_id"] == qid
    admin("ensure-user", "--username", username, "--password-env", "CC_VIEWER_PASSWORD")
    admin("link-planka-user", "--username", username, "--planka-identifier", username)
    _, result = _reply(stack, planka, card_id, viewer["id"], writer=writer)
    assert "存取權限" in result
    admin("grant", "--username", username, "--project-id", binding["project_id"], "--role", "viewer")
    _, result = _reply(stack, planka, card_id, viewer["id"], writer=writer)
    assert "operator 或 owner 權限" in result

    _, result = _reply(stack, planka, card_id, author, "/cc answer 9")
    assert "答案不符合題目要求" in result
    assert _task(op, tid)["state"] == "NEEDS_ATTENTION"
    assert [(q["id"], q["state"], q["answer"]) for q in _questions(op, tid)] == [(qid, "open", None)]


def test_owner_only_question_and_ignored_comments(setup):
    stack, planka, op, author, binding, _ = setup
    tid, card_id, qid = _ask(setup, requires_owner=True)
    _, result = _reply(stack, planka, card_id, author)
    assert "專案 owner" in result
    unmanaged = _item(planka.post(f"/api/lists/{binding['lists']['review']}/cards",
                                  {"type": "project", "name": "未受管卡片", "description": f"cc-task:{tid}", "position": 65536}))
    for target, commenter, text, outcome in [
        (unmanaged["id"], author, "/cc answer 2", "unmanaged"),
        (card_id, stack.env["CC_PLANKA_SERVICE_USER_ID"], "/cc answer 2", "echo"),
        (card_id, author, "一般留言", "ignored_comment"),
    ]:
        body = _event(target, commenter, text)
        if outcome == "echo":
            source = _marker_comments(planka, card_id, f"cc-question:{qid}")[0]
            assert source["userId"] == commenter
        else:
            source = _posted(planka, target, text)
        cid = body["data"]["item"]["id"] = source["id"]
        _send(stack, body)
        assert _delivery_outcome(body) == outcome
        assert _marker_comments(planka, target, f"cc-reply:{cid}") == []
    assert _task(op, tid)["state"] == "NEEDS_ATTENTION"
    assert [(q["id"], q["state"], q["answer"]) for q in _questions(op, tid)] == [(qid, "open", None)]


def test_missing_and_forged_text_cannot_answer(setup):
    stack, planka, op, author, _, _ = setup
    tid, card_id, qid = _ask(setup)
    for outcome in ("comment_missing", "ignored_comment"):
        body = _event(card_id, author)
        if outcome == "ignored_comment":
            body["data"]["item"]["id"] = _posted(planka, card_id, "一般留言")["id"]
        _send(stack, body)
        assert _delivery_outcome(body) == outcome
        assert not _marker_comments(planka, card_id, "cc-reply:" + body["data"]["item"]["id"])
        assert _task(op, tid)["open_question_id"] == qid
        assert [(q["state"], q["answer"]) for q in _questions(op, tid)] == [("open", None)]


def test_assign_excludes_other_projects(setup, tmp_path):
    stack, planka, op, author, binding, _ = setup
    other = stack.seed_board(f"IT-FB-{uuid.uuid4().hex[:12]}")
    agent = register(tmp_path, "codex-ai01", [other["project_id"]])
    tid = held_task(op, binding["project_id"], "專案隔離")["id"]
    card = _wait(lambda: _task(op, tid)["planka_card_id"])
    for selector in ("codex-ai01", agent["agent_id"][:8]):
        _, reply = _reply(stack, planka, card, author, f"/cc assign {selector}")
        assert reply.startswith("找不到指定的 agent\n")
    _, reply = _reply(stack, planka, card, author, "/cc assign codex-ai02")
    assert reply.startswith("已指定 agent")


def test_comment_history_includes_older_markers(setup, record_property):
    from cc_engine.adapters.planka.client import Planka

    _, planka, _, _, binding, _ = setup
    card = _item(planka.post(f"/api/lists/{binding['lists']['review']}/cards",
                             {"type": "project", "name": "留言分頁", "position": 65536}))
    card_id = card["id"]
    markers = ["cc-reply:1", "cc-event:e", "cc-question:q"]
    ids = {_posted(planka, card_id, text)["id"] for text in markers}
    for n in range(51):
        _posted(planka, card_id, f"測試留言 {n}")
    first = planka.get(f"/api/cards/{card_id}/comments")
    assert first.status == 200
    record_property("first_page_count", len(first.body["items"]))
    history = Planka(planka.base, bearer=planka.bearer).comments(card_id)
    assert ids <= {c["id"] for c in history}
    assert len(history) == len({c["id"] for c in history}) == 54
