import pytest
from cc_engine.domain.questions import validate_answer, validate_payload


def choice():
    return {"kind": "single", "prompt": "a\nb\tc", "options": [{"key": "1", "label": "選" * 200}, {"key": "2", "label": "b"}]}


@pytest.mark.parametrize("bad", ["\0", "\r", "\x1f", "\x7f", "\x85", "\ud800", "\udfff"])
def test_question_characters(bad):
    p = choice()
    assert not validate_payload(p)
    assert validate_payload({**p, "prompt": "a" + bad})
    p["options"][1]["label"] += bad
    assert validate_payload(p)


@pytest.mark.parametrize("field", ["extra", "nested", "long"])
def test_question_shape(field):
    p = choice()
    if field == "extra":
        p["extra"] = True
    elif field == "nested":
        p["options"][0]["extra"] = True
    else:
        p["options"][0]["label"] += "a"
    assert validate_payload(p)


@pytest.mark.parametrize(("q", "selected"), [(choice(), ["1"]), ({"kind": "text"}, [])])
def test_answer_limit(q, selected):
    assert not validate_answer(q, selected, "字" * 2000)
    assert validate_answer(q, selected, "字" * 2001)


def test_spec_change_note_serialized():
    from cc_engine.domain.questions import question_json

    q = dict.fromkeys(("id", "task_id", "attempt_id", "agent_id", "agent_unix_user", "kind", "prompt", "options",
                       "min_select", "max_select", "requires_owner", "state", "answer", "asked_at", "answered_at", "version"))
    assert question_json({**q, "spec_change_requested": True, "spec_change_note": "說明"})["spec_change_note"] == "說明"


def test_question_canceled_contract():
    import json
    from pathlib import Path

    from cc_evidence.manifest import schema_errors

    root = Path("contracts")
    event = json.loads((root / "fixtures/valid/event-envelope.question-canceled.json").read_text())
    assert event["type"] == "task.question_canceled"
    assert not schema_errors(event, "event-envelope.schema.json")
    for field in ("task_id", "question_id", "reason"):
        payload = event["payload"].copy()
        del payload[field]
        assert schema_errors({**event, "payload": payload}, "event-envelope.schema.json")
        payload[field] = ""
        assert schema_errors({**event, "payload": payload}, "event-envelope.schema.json")


@pytest.mark.parametrize("reason", ["retry", "task_canceled", "spec_revision_changed"])
def test_cancel_open_emits_once_for_locked_task(reason):
    from unittest.mock import Mock

    from cc_engine.domain import questions

    conn = Mock()
    conn.execute.return_value.fetchone.side_effect = [{"id": "q"}, None]
    task = {"id": "t", "project_id": "p", "version": 7}
    questions.cancel_open(conn, task, reason, "cid")
    questions.cancel_open(conn, task, reason, "cid")
    events = [call.args[1] for call in conn.execute.call_args_list if "insert into engine.outbox" in call.args[0]]
    event, = events
    assert event[:4] == ["p", "t", 8, "task.question_canceled"]
    assert event[4].obj == {"task_id": "t", "question_id": "q", "reason": reason}
    assert event[5] == "cid"


def test_question_columns_in_offline_migrations():
    """Check emitted DDL, including the indented CREATE TABLE in 0015 and Alembic operations."""
    import re
    from importlib import import_module
    from io import StringIO

    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    output = StringIO()
    context = MigrationContext.configure(dialect_name="postgresql", opts={"as_sql": True, "output_buffer": output})
    with Operations.context(context):
        for name in ("0015_task_questions", "0016_question_limits"):
            import_module("cc_engine.db.migrations.versions." + name).upgrade()
    ddl = output.getvalue().lower()
    table = ddl.split("create table engine.task_questions (")[1].split(");")[0]
    columns = set(re.findall(r"^\s*(\w+)\s+", table, re.M))
    columns.update(re.findall(r"alter table engine.task_questions add column (\w+)", ddl))
    assert columns >= set("id task_id attempt_id agent_id spec_revision_id kind prompt options min_select max_select requires_owner "
                          "state spec_change_requested spec_change_note answer answered_by answered_at asked_at remind_at reminded "
                          "planka_comment_id version".split())


@pytest.mark.parametrize(("state", "active"), [("NEEDS_ATTENTION", True), ("READY", False)])
def test_question_limit_attention_stays_while_the_task_needs_attention(state, active):
    """R5-N3: 問題過多 cannot be resolved away while the task still waits for a person."""
    from types import SimpleNamespace

    from cc_engine.domain import fleet

    conn = SimpleNamespace(execute=lambda *_: SimpleNamespace(fetchone=lambda: {"state": state}))
    x = {"kind": "fault", "dedup_key": "question_limit:6a0f5e0e-0000-4000-8000-000000000001", "task_id": "t", "agent_id": None}
    assert fleet.condition_active(conn, x) is active
