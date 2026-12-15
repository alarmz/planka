"""ADR-0018 §6 / ADR-0019 §2.5: every Command Center project bound to the same GitLab project (repo target) shares ONE mirror
of it. One fetch per target per worker round, however many projects are bound (the G4 dev run had 47 bound projects -> a 40-90 s
worker round when each project had its own mirror). Different targets have different mirrors."""
from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path
from typing import Any

from cc_engine.adapters import git_gitlab
from cc_engine.domain import gitlab_flow, repos


class _Rows:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self.rows = rows

    def fetchall(self) -> list[dict[str, Any]]:
        return self.rows

    def fetchone(self) -> dict[str, Any] | None:
        return self.rows[0] if self.rows else None


def _target(key: str, pid: int) -> dict[str, Any]:
    return {"id": f"t-{key}", "mirror_key": key, "gitlab_project_id": pid, "project_path": "cc-sandbox/app",
            "base_url": "https://127.0.0.1:47343", "secret_ref": "sandbox", "connection_id": "c1"}


class _Conn:
    def __init__(self, targets: list[dict[str, Any]]) -> None:
        self.targets = targets

    def execute(self, sql: str, params: Any = None) -> _Rows:
        return _Rows(self.targets if "repo_targets" in sql else [])


def _cfg(row: dict[str, Any]) -> git_gitlab.GitLabConfig:
    return git_gitlab.GitLabConfig(url="https://127.0.0.1:47343", project_id=int(row["gitlab_project_id"]), project_path="cc-sandbox/app",
                                   token="fake-token", ca_file="/dev/null")  # noqa: S106


def _sync(monkeypatch, tmp_path: Path, targets: list[dict[str, Any]]) -> list[tuple[str, int]]:
    @contextmanager
    def fake_tx(dsn: str):  # type: ignore[no-untyped-def]
        yield _Conn(targets)

    calls: list[tuple[str, int]] = []
    monkeypatch.setattr(gitlab_flow, "tx", fake_tx)
    monkeypatch.setattr(repos, "config_for_row", _cfg)
    monkeypatch.setattr(git_gitlab, "ensure_mirror", lambda root, key, cfg: calls.append((key, cfg.project_id)) or Path(root) / key)
    gitlab_flow.sync_mirrors("dsn", tmp_path)
    return calls


def test_the_mirror_of_a_project_is_its_targets_mirror(tmp_path: Path) -> None:
    (tmp_path / "gl-7.git").mkdir()
    (tmp_path / "gl-7.git" / "HEAD").write_text("ref: refs/heads/main\n")
    conn = _Conn([_target("gl-7", 7)])
    a = gitlab_flow.mirror(tmp_path, conn, "project-a")
    assert a == gitlab_flow.mirror(tmp_path, conn, "project-b")
    assert a.name.startswith("gl-7")


def test_one_fetch_per_target_however_many_projects_are_bound(monkeypatch, tmp_path: Path) -> None:
    assert _sync(monkeypatch, tmp_path, [_target("gl-7", 7)]) == [("gl-7", 7)]


def test_each_target_has_its_own_mirror(monkeypatch, tmp_path: Path) -> None:
    assert _sync(monkeypatch, tmp_path, [_target("gl-7", 7), _target("gl-abc", 9)]) == [("gl-7", 7), ("gl-abc", 9)]


def test_no_fetch_when_nothing_is_bound(monkeypatch, tmp_path: Path) -> None:
    assert _sync(monkeypatch, tmp_path, []) == []


def test_a_target_whose_secrets_are_missing_does_not_stop_the_others(monkeypatch, tmp_path: Path) -> None:
    def cfg(row: dict[str, Any]) -> git_gitlab.GitLabConfig:
        if row["mirror_key"] == "gl-bad":
            raise repos.SecretUnavailable("token of connection secret 'x' is missing")
        return _cfg(row)

    @contextmanager
    def fake_tx(dsn: str):  # type: ignore[no-untyped-def]
        yield _Conn([_target("gl-bad", 3), _target("gl-7", 7)])

    calls: list[str] = []
    monkeypatch.setattr(gitlab_flow, "tx", fake_tx)
    monkeypatch.setattr(repos, "config_for_row", cfg)
    monkeypatch.setattr(git_gitlab, "ensure_mirror", lambda root, key, c: calls.append(key) or Path(root) / key)
    gitlab_flow.sync_mirrors("dsn", tmp_path)
    assert calls == ["gl-7"]
