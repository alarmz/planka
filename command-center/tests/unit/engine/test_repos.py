"""ADR-0019 §2.2/§2.5: repo connections read their secrets from named files only; the browser never sees them."""
from __future__ import annotations

import os
from pathlib import Path

import pytest
from cc_engine.domain import repos

TOKEN = "glpat-SECRET-do-not-leak-0123456789"  # noqa: S105 - synthetic


def put(root: Path, ref: str, mode: int = 0o640, **files: str) -> Path:
    d = root / "gitlab" / ref
    d.mkdir(parents=True, exist_ok=True)
    for name, body in files.items():
        f = d / name.replace("_", ".")
        f.write_text(body)
        os.chmod(f, mode)
    return d


def full(root: Path, ref: str = "corp", mode: int = 0o640) -> Path:
    return put(root, ref, mode, token=TOKEN + "\n", ca_crt="-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n", webhook="hook-secret\n")


@pytest.mark.parametrize("name", ["sandbox", "corp-gitlab", "a", "a" * 40, "x1-2"])
def test_valid_names(name: str):
    assert repos.valid_name(name)


@pytest.mark.parametrize("name", ["", "-a", "A", "a" * 41, "../x", "a/b", "a.b", "a b", " a", "a\n"])
def test_invalid_names(name: str):
    assert not repos.valid_name(name)


def test_secret_status_reports_presence_and_mode_never_content(tmp_path: Path):
    full(tmp_path)
    st = repos.secret_status(tmp_path, "corp")
    assert st == {"token": "present", "ca": "present", "webhook": "present"}
    assert TOKEN not in repr(st)


def test_missing_and_world_readable_files_are_not_used(tmp_path: Path):
    put(tmp_path, "corp", 0o644, token=TOKEN)
    st = repos.secret_status(tmp_path, "corp")
    assert st == {"token": "bad_mode", "ca": "missing", "webhook": "missing"}
    with pytest.raises(repos.SecretUnavailable) as e:
        repos.read_secret(tmp_path, "corp", "token")
    assert TOKEN not in str(e.value)
    with pytest.raises(repos.SecretUnavailable):
        repos.read_secret(tmp_path, "nope", "token")


def test_a_bad_ref_never_touches_the_filesystem(tmp_path: Path):
    full(tmp_path, "corp")
    for bad in ("../gitlab/corp", "corp/..", "/etc"):
        with pytest.raises(repos.SecretUnavailable):
            repos.read_secret(tmp_path, bad, "token")
        assert repos.secret_status(tmp_path, bad) == {"token": "missing", "ca": "missing", "webhook": "missing"}


def test_a_symlinked_secret_is_refused(tmp_path: Path):
    d = full(tmp_path, "corp")
    (d / "token").unlink()
    (d / "token").symlink_to(tmp_path / "elsewhere")
    (tmp_path / "elsewhere").write_text(TOKEN)
    os.chmod(tmp_path / "elsewhere", 0o600)
    assert repos.secret_status(tmp_path, "corp")["token"] == "bad_mode"  # noqa: S105


def test_build_config_from_rows(tmp_path: Path):
    full(tmp_path)
    cfg = repos.build_config({"base_url": "https://gitlab.corp.test", "secret_ref": "corp"},
                             {"gitlab_project_id": 42, "project_path": "team/app"}, tmp_path, ("gitlab.corp.test",))
    assert cfg.project_id == 42 and cfg.project_path == "team/app" and cfg.token == TOKEN
    assert cfg.ca_file == str(tmp_path / "gitlab" / "corp" / "ca.crt")
    assert TOKEN not in repr(cfg)


def test_build_config_refuses_hosts_outside_the_allowlist(tmp_path: Path):
    full(tmp_path)
    with pytest.raises(ValueError):
        repos.build_config({"base_url": "https://evil.test", "secret_ref": "corp"},
                           {"gitlab_project_id": 1, "project_path": "a/b"}, tmp_path, ("gitlab.corp.test",))


def test_webhook_token_selects_its_connection(tmp_path: Path):
    put(tmp_path, "a", webhook="secret-a\n")
    put(tmp_path, "b", webhook="secret-b\n")
    conns = [{"id": "1", "secret_ref": "a"}, {"id": "2", "secret_ref": "b"}, {"id": "3", "secret_ref": "missing"}]
    assert repos.match_webhook(conns, "secret-b", tmp_path)["id"] == "2"
    assert repos.match_webhook(conns, "secret-a", tmp_path)["id"] == "1"
    assert repos.match_webhook(conns, "nope", tmp_path) is None
    assert repos.match_webhook(conns, "", tmp_path) is None
