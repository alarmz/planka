from contextlib import nullcontext
from types import SimpleNamespace

import pytest


@pytest.mark.parametrize(
    "comment, expected",
    [
        ("/cc answer 2", ("answer", ("2",), None)),
        ("/cc answer 1,3,8", ("answer", ("1", "3", "8"), None)),
        ("/cc answer 保留　原文  及 {data}", ("answer", (), "保留　原文  及 {data}")),
        ("/cc retry", ("retry", (), None)),
        ("/cc hold", ("hold", (), None)),
        ("/cc ready", ("ready", (), None)),
        ("/cc cancel", ("cancel", (), None)),
        ("/cc assign claude-ai01", ("assign", ("claude-ai01",), None)),
        ("/cc assign ABCD1234", ("assign", ("ABCD1234",), None)),
        ("/cc assign auto", ("assign", ("auto",), None)),
        ("/cc help", ("help", (), None)),
        ("/cc ", ("help", (), None)),
        ("/cc approve", ("help", (), None)),
        ("/cc Retry", ("help", (), None)),
        ("/cc  retry", ("help", (), None)),
        ("/cc retry ", ("help", (), None)),
        ("/cc retry now", ("help", (), None)),
        ("/cc answer", ("help", (), None)),
        ("/cc answer  yes", ("help", (), None)),
        ("/cc answer　yes", ("help", (), None)),
        ("/cc answer 文字　", ("help", (), None)),
        ("/cc answer first\nsecond", ("help", (), None)),
        ("/cc assign", ("help", (), None)),
        ("/cc assign auto extra", ("help", (), None)),
        ("/cc assign ../../agent", ("help", (), None)),
        ("/cc assign\tauto", ("help", (), None)),
        ("/cc answer " + "甲" * 1989, ("answer", (), "甲" * 1989)),
        ("/cc answer " + "甲" * 1990, ("help", (), None)),
    ],
)
def test_parse_uses_strict_command_grammar(comment, expected):
    from cc_engine.adapters.planka.commands import Command, parse

    assert parse(comment) == Command(*expected)


@pytest.mark.parametrize("comment", ["", "/cc", "/CC retry", "/cc　retry", "/cc\tretry", " /cc retry", "/ccx retry", "文字" * 2001])
def test_parse_requires_exact_prefix(comment):
    from cc_engine.adapters.planka.commands import parse

    assert parse(comment) is None


@pytest.fixture
def command_context(monkeypatch):
    from cc_engine.domain import access

    monkeypatch.setattr(access, "role_in", lambda *_: "operator")
    return SimpleNamespace(transaction=nullcontext), {"id": "user", "username": "operator"}, {"id": "task", "project_id": "project", "version": 7}


@pytest.mark.parametrize(
    "kind, comment, selected, answer_text",
    [
        ("single", "/cc answer 2", ["2"], None),
        ("multi", "/cc answer 1,3", ["1", "3"], None),
        ("text", "/cc answer 42", [], "42"),
        ("text", "/cc answer a {data}  b", [], "a {data}  b"),
    ],
)
def test_execute_submits_current_question_version_and_preserves_answer(monkeypatch, command_context, kind, comment, selected, answer_text):
    from cc_engine.adapters.planka import commands
    from cc_engine.domain import questions

    conn, user, task = command_context
    monkeypatch.setattr(questions, "open_question", lambda *_: {"id": "question", "version": 3, "kind": kind, "prompt": "題" * 41, "planka_comment_id": "99"})

    def answer(db, author, task_id, question_id, body, key, cid):
        assert db is conn and author is user
        assert (task_id, question_id, key, cid) == ("task", "question", "planka:planka-100", "planka-100")
        assert body == {"selected": selected, "text": answer_text, "expected_version": 3, "spec_change": False}
        return 200, {"task": {"state": "READY", "version": 8}}

    monkeypatch.setattr(questions, "answer", answer)
    assert commands.execute(conn, user, task, commands.parse(comment), "planka-100") == "已回答問題：" + "題" * 40 + " → " + comment[11:]


def test_execute_checks_account_and_role_before_mutating(monkeypatch, command_context):
    from cc_engine.adapters.planka import commands
    from cc_engine.domain import access

    conn, user, task = command_context
    cmd = commands.parse("/cc hold")
    assert commands.execute(conn, None, task, cmd, "cc") == "你的 Planka 帳號尚未對應 Command Center 帳號"
    monkeypatch.setattr(access, "role_in", lambda *_: "viewer")
    assert "operator" in commands.execute(conn, user, task, cmd, "cc")


@pytest.mark.parametrize(
    "command, changes, expected",
    [
        ("retry", {}, "已要求重試"),
        ("hold", {}, "已暫停任務"),
        ("ready", {}, "已要求將任務排入佇列"),
        ("cancel", {}, "已要求取消任務"),
        ("assign auto", {"agent_id": None}, "已恢復自動派工"),
        ("assign codex-ai01", {"agent_id": "agent-id"}, "已指定 agent"),
        ("assign ABCD", {"agent_id": "agent-id"}, "已指定 agent"),
    ],
)
def test_execute_uses_existing_task_command(monkeypatch, command_context, command, changes, expected):
    from cc_engine.adapters.planka import commands
    from cc_engine.domain import service

    conn, user, task = command_context
    conn.execute = lambda *_: SimpleNamespace(fetchall=lambda: [{"id": "agent-id", "unix_user": "codex-ai01"}])

    def run_command(db, task_id, key, body, actor, cid):
        assert db is conn
        assert (task_id, key, actor, cid) == ("task", "planka:planka-100", "user:operator (role operator)", "planka-100")
        assert body == {"command": command.split()[0], "expected_version": 7, **changes}
        return 200, {"state": "READY"}

    monkeypatch.setattr(service, "run_command", run_command)
    assert commands.execute(conn, user, task, commands.parse(f"/cc {command}"), "planka-100").startswith(expected)


@pytest.mark.parametrize("code, expected", [("invalid_transition", "任務目前狀態"), ("unexpected", "暫時無法")])
def test_execute_turns_exceptions_into_safe_replies(monkeypatch, command_context, code, expected):
    from cc_engine.adapters.planka import commands
    from cc_engine.domain import service
    from cc_engine.domain.errors import ApiError

    conn, user, task = command_context

    def reject(*_):
        if code == "unexpected":
            raise RuntimeError("internal detail")
        raise ApiError(422, code, "internal detail")

    monkeypatch.setattr(service, "run_command", reject)
    reply = commands.execute(conn, user, task, commands.parse("/cc ready"), "cc")
    assert expected in reply
    assert "internal detail" not in reply


@pytest.mark.parametrize(
    "kind, instruction",
    [("text", "/cc answer 你的答案"), ("single", "/cc answer 2"), ("multi", "/cc answer 1,3")],
)
def test_question_note_keeps_instructions_link_and_markers_when_truncated(kind, instruction):
    from cc_engine.adapters.planka import cardnotes

    options = [] if kind == "text" else [{"key": str(n), "label": "選項" * 500} for n in range(1, 9)]
    q = {"id": "q-7", "prompt": "請選擇" + "甲" * 995, "kind": kind, "options": options, "requires_owner": True}
    reply = cardnotes.question_note("e-1", q, "https://example.invalid/tasks/t")
    assert len(reply) <= 2000
    assert "請選擇" in reply
    assert instruction in reply
    assert "https://example.invalid/tasks/t" in reply
    assert "owner" in reply
    assert reply.splitlines()[-2:] == ["cc-event:e-1", "cc-question:q-7"]
    assert all(f"{opt['key']}. 選項" in reply for opt in options)


def test_answered_note_keeps_answer_author_and_event_marker():
    from cc_engine.adapters.planka import cardnotes

    question = {"answer": {"selected": ["1", "3"], "text": "說明" * 1_000}, "answered_by_username": "tester"}
    reply = cardnotes.answered_note("e-2", question, None)
    assert reply.startswith("已回答：1,3")
    assert "說明" in reply and "（由 tester）" in reply
    assert reply.endswith("cc-event:e-2")
    assert len(reply) <= 2000


def test_comment_markers_match_only_a_complete_line_from_the_service_user():
    from cc_engine.adapters.planka import cardnotes

    comments = [
        {"id": "1", "userId": "human", "text": "cc-reply:123"},
        {"id": "2", "userId": "service", "text": "cc-reply:1234"},
        {"id": "4", "userId": "service", "text": "quoted\ncc-reply:123\n\ncc-event:42"},
        {"id": "3", "userId": "service", "text": "結果\n\ncc-reply:123"},
    ]
    assert cardnotes.marker_comment(comments, "cc-reply:123", "service") == comments[-1]
    assert cardnotes.marker_comment(comments[:-1], "cc-reply:123", "service") is None
    reply = cardnotes.reply_note("123", "甲" * 2100)
    assert len(reply) <= 2000 and reply.endswith("\n\ncc-reply:123")


@pytest.mark.parametrize(
    "text, author, outcome",
    [
        ("一般留言", "50", "ignored_comment"),
        ("/CC retry", "50", "ignored_comment"),
        ("/cc retry", "99", "echo"),
    ],
)
def test_inbox_ignores_plain_comments_and_its_own_commands(text, author, outcome):
    from cc_engine.adapters.planka.sync import PlankaSync

    planka = SimpleNamespace(me=lambda: {"id": "99"}, comments=lambda _: [event["data"]["item"]])
    sync = PlankaSync("unused", planka)
    event = {"event": "commentCreate", "data": {"item": {"id": "10", "cardId": "20", "text": text, "userId": author}}}
    assert sync.handle_delivery("payload-hash", event) == outcome


def test_inbox_requires_a_matching_marker_and_ignores_replies_from_other_users(monkeypatch):
    from cc_engine.adapters.planka import sync

    task_id = "11111111-1111-4111-8111-111111111111"
    card = {"description": "ordinary card"}
    planka = SimpleNamespace(
        me=lambda: {"id": "99"},
        card=lambda _: card,
        comments=lambda _: [event["data"]["item"], {"id": "30", "text": "already replied\n\ncc-reply:10", "userId": "99"}],
    )

    def execute(sql, params):
        assert "engine.tasks" in sql
        assert list(map(str, params)) == [task_id, "20"]
        return SimpleNamespace(fetchone=lambda: {"id": task_id})

    monkeypatch.setattr(sync, "tx", lambda _: nullcontext(SimpleNamespace(execute=execute)))
    adapter = sync.PlankaSync("unused", planka)
    event = {"event": "commentCreate", "data": {"item": {"id": "10", "cardId": "20", "text": "/cc hold", "userId": "50"}}}
    assert adapter.handle_delivery("payload-hash", event) == "unmanaged"
    card["description"] = f"cc-task:{task_id}"
    assert adapter.handle_delivery("different-hash", event) == "comment_duplicate"


@pytest.mark.parametrize("stored, outcome", [
    ([], "comment_missing"),
    ([{"id": "10", "text": "一般留言", "userId": "50"}], "ignored_comment"),
    ([{"id": "10", "text": "/cc cancel", "userId": "99"}], "echo"),
])
def test_forged_comment_payload(stored, outcome):
    from cc_engine.adapters.planka.sync import PlankaSync

    pk = SimpleNamespace(me=lambda: {"id": "99"}, comments=lambda _: stored, card=lambda _: {"description": ""})
    item = {"id": "10", "cardId": "20", "text": "/cc cancel", "userId": "50"}
    assert PlankaSync("unused", pk).handle_delivery("key", {"event": "commentCreate", "data": {"item": item}}) == outcome


@pytest.mark.parametrize("posted, created, accepted", [
    ("101", "2026-01-02T00:00:00Z", False), ("100", None, False),
    (None, "2026-01-01T00:00:00Z", False), (None, None, False),
    (None, "2026-01-01T00:00:01Z", True),
])
def test_answer_order(monkeypatch, command_context, posted, created, accepted):
    from datetime import UTC, datetime

    from cc_engine.adapters.planka import commands
    from cc_engine.domain import questions

    conn, user, task = command_context
    task["comment_created_at"] = created
    q = {"id": "q", "version": 1, "kind": "text", "prompt": "何時", "planka_comment_id": posted,
         "asked_at": datetime(2026, 1, 1, tzinfo=UTC)}
    calls = []
    monkeypatch.setattr(questions, "open_question", lambda *_: q)
    monkeypatch.setattr(questions, "answer", lambda *args: calls.append(args))
    reply = commands.execute(conn, user, task, commands.parse("/cc answer 明天"), "planka-100")
    assert len(calls) == int(accepted)
    assert reply == ("已回答問題：何時 → 明天" if accepted else "此留言早於目前待回答的問題，請針對新問題重新回答")


@pytest.mark.parametrize("selector", ["outside", "abcd"])
def test_assign_outside_project(command_context, selector):
    from cc_engine.adapters.planka import commands

    conn, user, task = command_context

    def lookup(sql, params):
        assert "engine.agent_projects" in sql and "project" in params
        return SimpleNamespace(fetchall=lambda: [])

    conn.execute = lookup
    assert commands.execute(conn, user, task, commands.parse(f"/cc assign {selector}"), "cc") == "找不到指定的 agent"


def test_question_canceled_replay(monkeypatch):
    from cc_engine.adapters.planka import sync

    event = {"type": "task.question_canceled", "event_id": "e", "aggregate_id": "t",
             "payload": {"task_id": "t", "question_id": "q", "reason": "cancel"}}
    row = {"task_id": "t", "project_id": "p", "planka_card_id": "20"}
    conn = SimpleNamespace(execute=lambda *_: SimpleNamespace(fetchone=lambda: row, fetchall=lambda: [event]))
    monkeypatch.setattr(sync, "tx", lambda _: nullcontext(conn))
    notes = []
    pk = SimpleNamespace(me=lambda: {"id": "99"}, comments=lambda _: notes,
                         comment=lambda card, text: notes.append({"cardId": card, "userId": "99", "text": text}))
    adapter = sync.PlankaSync("", pk)
    monkeypatch.setattr(adapter, "project_task", lambda _: None)
    assert adapter.publish_outbox() == adapter.publish_outbox() == 1
    assert notes == [{"cardId": "20", "userId": "99", "text": "這個問題已取消\n\ncc-event:e"}]


@pytest.mark.parametrize("repeated", [True, False])
def test_comment_pages(monkeypatch, repeated):
    from cc_engine.adapters.planka.client import Planka

    pk = Planka("http://example.invalid")
    first = [{"id": "14"}, {"id": "13"}]
    older = [{"id": str(i), "text": marker} for i, marker in enumerate(["cc-event:e", "cc-question:q", "cc-reply:1"], 10)]
    pages = {"/api/cards/1": {"item": {"commentsTotal": 5}}, "/api/cards/1/comments": {"items": first},
             "/api/cards/1/comments?beforeId=13": {"items": first if repeated else older}}
    monkeypatch.setattr(pk, "req", lambda method, path: pages.pop(path))
    assert pk.comments("1") == (first if repeated else first + older)
    assert not pages


def test_inbox_uses_real_author_and_command(monkeypatch):
    from cc_engine.adapters.planka import commands, sync

    tid = "11111111-1111-4111-8111-111111111111"
    source = {"id": "10", "cardId": "20", "userId": "51", "text": "/cc hold"}
    notes = []
    pk = SimpleNamespace(me=lambda: {"id": "99"}, comments=lambda _: [source],
                         card=lambda _: {"description": f"cc-task:{tid}"}, comment=lambda *args: notes.append(args))

    def execute(sql, params):
        if "engine.users" in sql:
            assert params == ["51"]
            return SimpleNamespace(fetchall=lambda: [{"username": "real"}])
        return SimpleNamespace(fetchone=lambda: {"id": tid, "project_id": "p", "version": 1})

    monkeypatch.setattr(sync, "tx", lambda _: nullcontext(SimpleNamespace(execute=execute, transaction=nullcontext)))
    monkeypatch.setattr(sync.service, "idempotent", lambda *_: ("digest", None))
    monkeypatch.setattr(sync.service, "remember", lambda *_: None)
    monkeypatch.setattr(commands.access, "role_in", lambda *_: "operator")
    calls = []

    def run_command(db, task_id, key, body, actor, cid):
        calls.append((body["command"], actor))
        return 200, {}

    monkeypatch.setattr(sync.service, "run_command", run_command)
    item = {**source, "userId": "50", "text": "/cc cancel"}
    event = {"event": "commentCreate", "data": {"item": item}}
    assert sync.PlankaSync("", pk).handle_delivery("key", event) == "comment_replied"
    assert calls == [("hold", "user:real (role operator)")]
    assert notes == [("20", "已暫停任務。\n\ncc-reply:10")]


@pytest.mark.parametrize("text, author", [("一般留言", "50"), ("/cc retry", "99")])
def test_plain_and_own_comments_do_not_call_planka_for_the_comment_list(text, author):
    """R6-N2: most comment webhooks are plain comments or the service user's own notes; they must not cost Planka requests."""
    from cc_engine.adapters.planka.sync import PlankaSync

    def comments(_):
        raise AssertionError("the comment list was fetched")

    sync = PlankaSync("unused", SimpleNamespace(me=lambda: {"id": "99"}, comments=comments))
    event = {"event": "commentCreate", "data": {"item": {"id": "10", "cardId": "20", "text": text, "userId": author}}}
    assert sync.handle_delivery("payload-hash", event) in ("ignored_comment", "echo")
