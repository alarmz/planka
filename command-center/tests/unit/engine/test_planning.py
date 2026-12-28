import pytest
from cc_engine.domain import planning


def document():
    return {"name": "Demo", "content_markdown": "# Draft", "proposal": {"tasks": [
        {"key": k, "title": k, "priority": 1, "capability": "dev", "requirement_ids": ["R1"], "depends_on": deps}
        for k, deps in [("a", []), ("b", ["a"])]
    ]}}


@pytest.mark.parametrize("problem", ["cycle", "shape", "scope", "parent"])
def test_validation(problem):  # G7-R2/R3
    doc = document()
    assert planning.problem(doc) is None
    task = doc["proposal"]["tasks"][0]
    task.update({"cycle": {"depends_on": ["b"]}, "shape": {"extra": True}, "scope": {"capability": "plan"}, "parent": {"parent": "b"}}[problem])
    assert planning.problem(doc)


def test_reject_before_save():  # G7-R11
    doc = document()
    doc["proposal"]["tasks"][1]["title"] = "glpat-" + "x" * 24
    assert planning.problem(doc) == "secret_detected"


def test_unknown_empty_parent():  # G7-R3
    doc = document()
    doc["proposal"]["tasks"][0]["parent"] = ""
    assert planning.problem(doc)


def test_failed_attempt_cannot_save_even_a_valid_document():  # G7-R3
    from unittest.mock import Mock

    db = Mock()
    db.execute.return_value.fetchone.side_effect = [{"id": "p", "failures": 0, "project_id": None}, None]
    att = {"id": "a", "agent_id": "agent", "proposal_id": "p", "stop_reason": None}
    body = {"findings": [document()], "failure_class": "evidence_missing", "exit_code": 0}
    assert planning.complete(db, att, body, "c")["attempt_state"] == "failed"


def test_spec_language_is_safe():  # FIX-E3 M3 / G7-R11
    doc = document()
    doc["content_markdown"] = "password: 至少 12 字元"
    doc["proposal"]["tasks"][0]["title"] = "Rotate secret: weekly"
    planning.check_text("token: 由使用者輸入")
    assert planning.problem(doc) is None
    assert not planning.unsafe({"messages": ["credential: optional"], "spec": doc})
    assert planning.unsafe("-----BEGIN PRIVATE KEY-----")


@pytest.mark.parametrize("state", ["pending", "planning", "needs_input", "failed", "awaiting_owner"])
def test_reject_proposer(state):  # FIX-E3 M4
    from unittest.mock import Mock, patch

    p = dict(id="p", proposer_id="u", owner_id="other", project_id=None, version=1, status=state)
    db = Mock()
    with (patch.object(planning, "get", side_effect=[p, dict(p, status="rejected")]),
          patch.object(planning, "visible", return_value=[p]), patch.object(planning, "view", side_effect=lambda row: row),
          patch.object(planning.users, "has_role", return_value=False), patch.object(planning.service, "audit") as audit):
        result = planning.decide(db, None, dict(id="u", username="user"), "p", "reject", {"expected_version": 1}, "cid")
        assert result["status"] == "rejected"
        audit.assert_called_once_with(db, "user:user", "proposal.reject", "proposal:p", "ok", "cid")


def test_hidden_decision():  # FIX-E3 m8
    from unittest.mock import Mock, patch

    db = Mock()
    with (patch.object(planning, "get", return_value=dict(owner_id="other")), patch.object(planning, "visible", return_value=[]),
          pytest.raises(planning.ApiError) as error):
        planning.decide(db, None, dict(id="u", username="user"), "p", "create", {}, "cid")
    assert error.value.status == 404


def test_rejection_survives_late_finish():  # FIX-E3 M4/m2
    from unittest.mock import Mock

    db = Mock()
    db.execute.return_value.fetchone.side_effect = [dict(id="p", status="rejected", project_id=None), None]
    att = dict(id="a", proposal_id="p", agent_id="agent", stop_reason=None)
    result = planning.complete(db, att, dict(exit_code=0, findings=[document()]), "cid")
    assert result["attempt_state"] != "succeeded"
    assert not any("update engine.project_proposals" in call.args[0] for call in db.execute.call_args_list)


def test_blocked_instructions_close_attempt():  # FIX-E3 M3/m7/m3
    from unittest.mock import Mock, patch

    from cc_engine.domain import runner_gateway

    db = Mock()
    att = dict(id="a", proposal_id="p", state="running", stage_kind="plan", agent_id="agent")
    proposal = dict(id="p", status="planning", project_id=None, failures=0)
    with (patch.object(runner_gateway, "_fenced", return_value=dict(attempt=att, lease=dict(id="l"))),
          patch.object(planning, "get", return_value=proposal),
          patch.object(planning, "instructions", side_effect=planning.ApiError(422, "secret_detected", "blocked")),
          patch.object(planning.fleet, "raise_attention") as alert):
        result = runner_gateway.instructions(db, dict(id="agent"), "a", dict(epoch=1, fencing_token=""))
        assert result == {"stage_kind": "plan", "failure_class": "secret_detected"}
        assert alert.call_args.kwargs.get("agent_id") is None
        assert alert.call_args.kwargs.get("project_id") is None
        assert any("update engine.leases set released_at" in c.args[0] for c in db.execute.call_args_list)
        assert any("failed" in c.args[1] and "secret_detected" in c.args[1] for c in db.execute.call_args_list)


def test_expiry_alerts_fleet():  # FIX-E3 m2
    from unittest.mock import Mock, patch

    from cc_engine.domain import runner_gateway

    db = Mock()
    db.execute.return_value.fetchall.return_value = [dict(lease_id="l", attempt_id="a", agent_id="g", task_id=None)]
    with patch.object(planning.fleet, "raise_attention") as alert:
        runner_gateway.expire_leases(db)
        assert alert.call_args.kwargs["attempt_id"] == "a"
        assert alert.call_args.kwargs["agent_id"] == "g"


def test_downgrade_cleans_only_plan_attempts():  # FIX-E3 m5
    import importlib
    import sqlite3
    from unittest.mock import patch

    migration = importlib.import_module("cc_engine.db.migrations.versions.0025_p2_planning")
    with patch.object(migration.op, "execute") as execute:
        migration.downgrade()
    cleanup = execute.call_args.args[0].split("alter table engine.attempts")[0]
    db = sqlite3.connect(":memory:")
    db.executescript("""attach ':memory:' as engine;
        pragma foreign_keys=on;
        create table engine.attempts(id integer primary key, stage_kind text);
        insert into engine.attempts values(1,'plan'),(2,'dev');""")
    for table in ("leases", "attempt_events", "attentions"):
        db.executescript(f"""create table engine.{table}(attempt_id integer references attempts(id));
            insert into engine.{table} values(1),(2);""")
    db.executescript(cleanup)
    assert db.execute("select id from engine.attempts").fetchall() == [(2,)]
    db.close()


NOTION_NEW = "ntn_" + "4" * 11 + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"      # the shape of an internal-integration token (synthetic)
NOTION_OLD = "secret_" + "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hI6kL9nO2q"   # the older shape (synthetic, 43 characters)


@pytest.mark.parametrize("key", [NOTION_NEW, NOTION_OLD])
def test_a_notion_key_never_enters_planning_content(key):  # review P2-VB #2 (G7-R11, ADR-0025 §2.1)
    doc = document()
    doc["content_markdown"] = f"把文件歸檔到 Notion，API key 是 {key}"
    assert planning.problem(doc) == "secret_detected"
    assert planning.unsafe({"idea": f"api key {key}"})
    with pytest.raises(Exception) as e:
        planning.check_text(f"key：{key}")
    assert key not in str(e.value) and key not in str(getattr(e.value, "details", ""))


def test_words_that_only_start_like_a_notion_key_are_ordinary_text():  # no return of the false positives of FIX-E3 M3
    doc = document()
    doc["content_markdown"] = "secret_management_policy 與 ntn_page_id 是欄位名稱；secret_rotation_interval_days: 30"
    assert planning.problem(doc) is None
