from types import SimpleNamespace
from unittest.mock import Mock

from cc_engine.domain import board_factory, users


def test_template_and_replay(monkeypatch):  # G7-R12
    pk = Mock()
    pk.req.side_effect = [{"item": {"id": "10"}}, {"item": {"id": "20"}}]
    pk.create_list.side_effect = [{"id": str(n)} for n in range(6)]
    monkeypatch.setattr(board_factory, "Planka", lambda *a, **kw: pk, raising=False)
    defaults = Mock()
    monkeypatch.setattr(users, "apply_default_grants", defaults)
    db = Mock()
    db.execute.return_value.fetchone.side_effect = [None, {"id": "p"}, {"id": "p"}]
    cfg = SimpleNamespace(planka_url="fake", planka_api_key="")
    for _ in range(2):
        assert board_factory.create_project(db, cfg, name="Demo", key="import:x", owner_id="a", operator_id="b", actor="user:a", cid="c") == "p"
    assert pk.req.call_count == 2
    assert pk.create_list.call_count == 6
    assert "等待處理" in [c.args[1] for c in pk.create_list.call_args_list]
    defaults.assert_called_once_with(db, "p")
