"""ADR-0018 §6: every Command Center project bound to the sandbox GitLab project shares ONE mirror of it. One fetch per worker
round, however many projects are bound (the G4 dev run had 47 bound projects -> a 40-90 s worker round, broker ops waited)."""
from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path
from typing import Any

from cc_engine.adapters import git_gitlab
from cc_engine.domain import gitlab_flow


class _Rows:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self.rows = rows

    def fetchall(self) -> list[dict[str, Any]]:
        return self.rows


class _Conn:
    def __init__(self, n: int) -> None:
        self.n = n

    def execute(self, sql: str, params: Any = None) -> _Rows:
        return _Rows([{"id": f"p{i}", "n": self.n} for i in range(self.n)] if "repo_binding" in sql else [])


def _cfg() -> git_gitlab.GitLabConfig:
    return git_gitlab.GitLabConfig(url="https://127.0.0.1:47343", project_id=7, project_path="cc-sandbox/app", token="fake-token", ca_file="/dev/null")  # noqa: S106


def test_all_bound_projects_share_the_gitlab_projects_mirror(monkeypatch) -> None:
    monkeypatch.setattr(gitlab_flow, "config", _cfg)
    assert gitlab_flow.mirror_key("project-a") == gitlab_flow.mirror_key("project-b") == "gl-7"


def test_one_fetch_per_round_however_many_projects_are_bound(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(gitlab_flow, "config", _cfg)

    @contextmanager
    def fake_tx(dsn: str):  # type: ignore[no-untyped-def]
        yield _Conn(47)

    calls: list[str] = []
    monkeypatch.setattr(gitlab_flow, "tx", fake_tx)
    monkeypatch.setattr(git_gitlab, "ensure_mirror", lambda root, key, cfg: calls.append(key) or Path(root) / key)
    gitlab_flow.sync_mirrors("dsn", tmp_path)
    assert calls == ["gl-7"]


def test_no_fetch_when_nothing_is_bound(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(gitlab_flow, "config", _cfg)

    @contextmanager
    def fake_tx(dsn: str):  # type: ignore[no-untyped-def]
        yield _Conn(0)

    calls: list[str] = []
    monkeypatch.setattr(gitlab_flow, "tx", fake_tx)
    monkeypatch.setattr(git_gitlab, "ensure_mirror", lambda root, key, cfg: calls.append(key) or Path(root) / key)
    gitlab_flow.sync_mirrors("dsn", tmp_path)
    assert calls == []
