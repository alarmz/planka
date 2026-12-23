"""ADR-0027 §7: why a candidate's pipeline failed goes back to the dev agent. The job log is cleaned (GitLab's own
framing, colours, secrets) and cut to its end before it is stored or shown to a model."""
from __future__ import annotations

import ssl
from pathlib import Path

import httpx
from cc_engine.adapters import git_gitlab
from cc_engine.domain import ci_log

TOKEN = "glpat-SECRET-check-0123456789"  # noqa: S105 - synthetic
TRACE = "\n".join([
    "2026-12-21T09:08:08.100000Z 00O Running with gitlab-runner 18.0.0",
    "2026-12-21T09:08:08.236039Z 00O+section_start:1797844088:step_script\x1b[0K",
    "2026-12-21T09:08:08.253708Z 01O \x1b[32;1m$ sh ci/run-tests.sh\x1b[0;m",
    "2026-12-21T09:08:08.261840Z 01E find: unrecognized: -printf",
    "2026-12-21T09:08:08.262000Z 01O export DEPLOY_TOKEN=abcdef0123456789abcdef",
    "2026-12-21T09:08:08.276928Z 01O FAIL tests/list-work.sh",
    "2026-12-21T09:08:08.309157Z 00O section_end:1797844088:step_script\x1b[0K",
    "2026-12-21T09:08:08.344402Z 00O \x1b[31;1mERROR: Job failed: exit status 1\x1b[0;m",
])


def test_clean_keeps_the_script_output_without_framing_colours_or_secrets():
    out = ci_log.clean(TRACE)
    assert "find: unrecognized: -printf" in out and "FAIL tests/list-work.sh" in out
    assert "ERROR: Job failed: exit status 1" in out
    assert "\x1b" not in out and "section_start" not in out and "2026-12-21T09" not in out
    assert "abcdef0123456789abcdef" not in out and "[REDACTED]" in out
    assert "Running with gitlab-runner" not in out, "only the script section and what follows it"


def test_clean_keeps_the_end_of_a_long_log_and_plain_text_without_sections():
    long = "\n".join(f"line {i}" for i in range(5000)) + "\nthe real error"
    out = ci_log.clean(long)
    assert out.endswith("the real error") and len(out) <= ci_log.MAX_CHARS and "line 10\n" not in out
    assert ci_log.clean("") == "" and ci_log.clean("\x1b[0K\n") == ""


def client(handler, tmp_path: Path, monkeypatch) -> git_gitlab.GitLabClient:
    ca = tmp_path / "ca.crt"
    ca.write_text("x")
    monkeypatch.setattr(git_gitlab.GitLabConfig, "ssl_context", lambda self: ssl.create_default_context())
    cfg = git_gitlab.GitLabConfig(url="https://127.0.0.1:47343", project_id=42, project_path="team/app", token=TOKEN, ca_file=str(ca))
    return git_gitlab.GitLabClient(cfg, httpx.MockTransport(handler))


def test_failed_job_logs_reads_every_failed_job_oldest_first(tmp_path, monkeypatch):
    seen: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append(f"{req.url.path}?{req.url.query.decode()}")
        if req.url.path.endswith("/pipelines/485/jobs"):
            return httpx.Response(200, json=[{"id": 9, "name": "test", "status": "failed"}, {"id": 8, "name": "lint", "status": "failed"},
                                             {"id": 7, "name": "docs", "status": "failed"}, {"id": 6, "name": "build", "status": "failed"}])
        if req.url.path.endswith("/jobs/8/trace"):
            return httpx.Response(200, text=TRACE)
        if req.url.path.endswith("/jobs/7/trace"):
            return httpx.Response(200, text="docs broke")
        return httpx.Response(404)   # job 6 has no trace: it is skipped, not an error

    got = client(handler, tmp_path, monkeypatch).failed_job_logs(485, limit=3)
    assert got == [{"job": "docs", "trace": "docs broke"}, {"job": "lint", "trace": TRACE}], "at most `limit` jobs, oldest first"
    assert "scope[]=failed" in seen[0].replace("%5B%5D", "[]")
    assert not any("/jobs/9/" in u for u in seen)


def test_failed_job_logs_is_empty_without_a_failed_job(tmp_path, monkeypatch):
    assert client(lambda r: httpx.Response(200, json=[]), tmp_path, monkeypatch).failed_job_logs(1) == []


def test_combine_gives_every_failed_job_its_share_of_the_log():
    """A pipeline with a lint job and a test job failing: the dev agent has to see both reasons."""
    one = ci_log.combine([{"job": "test", "trace": TRACE}])
    assert one == ("test", ci_log.clean(TRACE)), "a single job is stored as before, without a heading"
    names, text = ci_log.combine([{"job": "lint", "trace": "x" * 9000 + "\nlint error at end"}, {"job": "test", "trace": TRACE},
                                  {"job": "empty", "trace": "\x1b[0K"}])
    assert names == "lint, test"
    assert "== job `lint` ==" in text and "== job `test` ==" in text and "empty" not in text
    assert "lint error at end" in text and "find: unrecognized: -printf" in text
    assert len(text) <= ci_log.MAX_CHARS + 200
    assert ci_log.combine([]) == ("", "")
