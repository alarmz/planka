"""GitLab side of the Git broker (ADR-0018, ADR-0008, SPEC §6.2). The broker is the ONLY writer to GitLab.

- GitLabConfig: remote = https on an allow-listed host, a fixed project path; TLS verified against ONE configured CA (never off).
- Mirror: a local bare repo per project (the broker's isolated clone). Bundles are verified there by git_local before anything
  leaves the Engine; code from a commit is never executed.
- push: only controlled refs (agent/<task>/<attempt>, cc/candidate/<task>/<n>), never force, never main, never tags.
- merge_push: the verified candidate is fast-forward pushed to main (compare-and-swap: a moved target is a non-fast-forward
  push and is refused), then read back (SHA via ls-remote, tree via fetch). An exit code is not a merge.
- GitLabClient: MRs deduplicated by an operation-key marker; a lost response is reconciled by looking the MR up again.

The token goes to git through the environment (GIT_CONFIG_COUNT), never argv; it is never logged or returned.
"""
from __future__ import annotations

import base64
import re
import ssl
import subprocess
import time
import urllib.parse
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx

from cc_engine.adapters import git_local
from cc_engine.adapters.git_local import GitError, Rejected, TargetMoved

FINAL_PIPELINE_STATES = frozenset({"success", "failed", "canceled", "skipped"})
DEFAULT_HOSTS = ("gitlab.ccs4.test", "127.0.0.1", "localhost")
_SEG = r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}"
ALLOWED_REF = re.compile(rf"^refs/heads/(agent/{_SEG}/{_SEG}|cc/candidate/{_SEG}/[0-9]{{1,6}})$")
_PROJECT_PATH = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}(/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}){1,3}$")
_SHA = re.compile(r"^[0-9a-f]{40}$")
_TLS_MARKERS = ("SSL certificate problem", "server certificate verification failed", "certificate verify failed",
                "unable to get local issuer certificate", "self-signed certificate")


class GitLabError(GitError):
    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


class Unavailable(GitLabError):
    """Timeout or connection failure: the outcome of a write is unknown and must be reconciled."""


class TLSRefused(GitLabError):
    """The server certificate does not verify against the configured CA (SPEC §6.2: never disable TLS)."""


@dataclass(frozen=True)
class GitLabConfig:
    url: str
    project_id: int
    project_path: str
    token: str = field(repr=False)
    ca_file: str
    allowed_hosts: tuple[str, ...] = DEFAULT_HOSTS
    broker_user: str = "cc-broker"

    def __post_init__(self) -> None:
        u = urllib.parse.urlsplit(self.url)
        if u.scheme != "https" or u.username or u.password or u.query or u.fragment or u.path not in ("", "/"):
            raise ValueError("GitLab URL must be https://host[:port] without credentials or path")
        if (u.hostname or "") not in self.allowed_hosts:
            raise ValueError("GitLab host is not allow-listed")
        if not _PROJECT_PATH.match(self.project_path) or ".." in self.project_path:
            raise ValueError("unsafe GitLab project path")
        if not isinstance(self.project_id, int) or self.project_id <= 0:
            raise ValueError("bad GitLab project id")
        if not self.ca_file:
            raise ValueError("a CA file is required (TLS verification is never disabled)")

    @property
    def base(self) -> str:
        return self.url.rstrip("/")

    @property
    def remote(self) -> str:
        return f"{self.base}/{self.project_path}.git"

    def ssl_context(self) -> ssl.SSLContext:
        """Trusts ONLY the configured CA (not the system store)."""
        return ssl.create_default_context(cafile=self.ca_file)

    @staticmethod
    def from_env(env: dict[str, str]) -> GitLabConfig:
        hosts = tuple(h for h in env.get("CC_GITLAB_ALLOWED_HOSTS", ",".join(DEFAULT_HOSTS)).split(",") if h)
        return GitLabConfig(url=env["CC_GITLAB_INTERNAL_URL"], project_id=int(env["CC_GITLAB_PROJECT_ID"]),
                            project_path=env.get("CC_GITLAB_PROJECT_PATH", "cc-sandbox/app"), token=env["CC_GITLAB_BROKER_TOKEN"],
                            ca_file=env["CC_GITLAB_CA_FILE"], allowed_hosts=hosts)


def _is_tls(exc: BaseException) -> bool:
    seen: BaseException | None = exc
    while seen is not None:
        if isinstance(seen, ssl.SSLError) or any(m in str(seen) for m in _TLS_MARKERS):
            return True
        seen = seen.__cause__ or seen.__context__
    return False


TRACE_TAIL = 200_000  # characters of a job trace worth reading: the failure is at its end


class GitLabClient:
    def __init__(self, cfg: GitLabConfig, transport: httpx.BaseTransport | None = None, timeout: float = 15.0) -> None:
        self.cfg = cfg
        self._http = httpx.Client(base_url=f"{cfg.base}/api/v4", headers={"PRIVATE-TOKEN": cfg.token}, verify=cfg.ssl_context(),
                                  transport=transport, timeout=timeout, follow_redirects=False)

    def __repr__(self) -> str:
        return f"GitLabClient({self.cfg.base}, project={self.cfg.project_id})"

    def _p(self, suffix: str) -> str:
        return f"/projects/{self.cfg.project_id}{suffix}"

    def request(self, method: str, path: str, *, allow_404: bool = False, text: bool = False, **kw: Any) -> Any:
        try:
            r = self._http.request(method, path, **kw)
        except httpx.TimeoutException as e:
            raise Unavailable(f"GitLab {method} timed out") from e
        except httpx.TransportError as e:
            if _is_tls(e):
                raise TLSRefused("GitLab certificate does not verify against the configured CA") from e
            raise Unavailable(f"GitLab {method} failed: {type(e).__name__}") from e
        if r.status_code == 404 and allow_404:
            return None
        if r.status_code >= 400:
            msg = r.text[:300].replace(self.cfg.token, "***")
            raise GitLabError(f"GitLab {method} {r.status_code}: {msg}", r.status_code)
        if text:
            return r.text
        return r.json() if r.content else None

    # -- branches / MRs -------------------------------------------------------------------------------------------
    def branch_sha(self, name: str) -> str | None:
        b = self.request("GET", self._p(f"/repository/branches/{urllib.parse.quote(name, safe='')}"), allow_404=True)
        return str(b["commit"]["id"]) if b else None

    def mrs_for(self, source_branch: str) -> list[dict[str, Any]]:
        out = self.request("GET", self._p("/merge_requests"), params={"source_branch": source_branch, "state": "all", "per_page": 100})
        return list(out or [])

    @staticmethod
    def marker(op_key: str) -> str:
        return f"<!-- cc-op:{op_key} -->"

    def _find_marked(self, source_branch: str, op_key: str) -> dict[str, Any] | None:
        mk = self.marker(op_key)
        for m in self.mrs_for(source_branch):
            if mk in (m.get("description") or "") and m.get("state") in ("opened", "merged", "locked"):
                return m
        return None

    def ensure_mr(self, source_branch: str, target_branch: str, title: str, *, op_key: str, body: str = "",
                  reconcile_attempts: int = 5, reconcile_delay: float = 1.0) -> tuple[dict[str, Any], str]:
        """Exactly one MR per operation key: 'existing' | 'created' | 'reconciled' (the create's response was lost)."""
        found = self._find_marked(source_branch, op_key)
        if found:
            return found, "existing"
        desc = f"{body}\n\n{self.marker(op_key)}".strip()
        try:
            mr = self.request("POST", self._p("/merge_requests"), json={"source_branch": source_branch, "target_branch": target_branch,
                                                                       "title": title, "description": desc, "remove_source_branch": False})
            return dict(mr), "created"
        except Unavailable:
            pass
        except GitLabError as e:
            if e.status != 409:   # 409: an open MR for this source already exists -> look it up
                raise
        for _ in range(reconcile_attempts):
            found = self._find_marked(source_branch, op_key)
            if found:
                return found, "reconciled"
            time.sleep(reconcile_delay)
        raise Unavailable("MR create outcome unknown; retry with the same operation key")

    def add_note(self, mr_iid: int, body: str) -> dict[str, Any]:
        return dict(self.request("POST", self._p(f"/merge_requests/{int(mr_iid)}/notes"), json={"body": body}))

    def notes(self, mr_iid: int) -> list[dict[str, Any]]:
        out = self.request("GET", self._p(f"/merge_requests/{int(mr_iid)}/notes"), params={"sort": "asc", "per_page": 100})
        return list(out or [])

    # -- pipelines --------------------------------------------------------------------------------------------------
    def latest_pipeline(self, ref: str, sha: str) -> dict[str, Any] | None:
        out = self.request("GET", self._p("/pipelines"), params={"ref": ref, "sha": sha, "order_by": "id", "sort": "desc", "per_page": 1})
        return dict(out[0]) if out else None

    def pipeline(self, pipeline_id: int) -> dict[str, Any] | None:
        out = self.request("GET", self._p(f"/pipelines/{int(pipeline_id)}"), allow_404=True)
        return dict(out) if out else None

    def failed_job_logs(self, pipeline_id: int, limit: int = 3) -> list[dict[str, str]]:
        """[{job, trace}] of a pipeline's failed jobs that have a trace, oldest first, at most `limit` jobs asked
        (the raw trace: the caller cleans it)."""
        jobs = self.request("GET", self._p(f"/pipelines/{int(pipeline_id)}/jobs"), params={"scope[]": "failed", "per_page": 100}) or []
        failed = sorted((j for j in jobs if isinstance(j, dict) and j.get("status") == "failed"), key=lambda j: int(j["id"]))
        out: list[dict[str, str]] = []
        for j in failed[:limit]:
            trace = self.request("GET", self._p(f"/jobs/{int(j['id'])}/trace"), allow_404=True, text=True)
            if trace:
                out.append({"job": str(j.get("name") or ""), "trace": str(trace)[-TRACE_TAIL:]})
        return out

    def commit(self, sha: str) -> dict[str, Any] | None:
        out = self.request("GET", self._p(f"/repository/commits/{sha}"), allow_404=True)
        return dict(out) if out else None


# -- git transport ------------------------------------------------------------------------------------------------------
def _remote_env(cfg: GitLabConfig) -> dict[str, str]:
    basic = base64.b64encode(f"{cfg.broker_user}:{cfg.token}".encode()).decode()
    return {"GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "http.extraHeader", "GIT_CONFIG_VALUE_0": f"Authorization: Basic {basic}"}


def _rgit(repo: Path, cfg: GitLabConfig, *args: str, check: bool = True) -> subprocess.CompletedProcess[bytes]:
    """git against the configured remote only: https allowed, every other protocol off, TLS verified with the configured CA,
    no credential helpers, no redirects, no hooks."""
    cmd = ["git", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
           "-c", "http.sslVerify=true", "-c", f"http.sslCAInfo={cfg.ca_file}", "-c", "credential.helper=",
           "-c", "http.followRedirects=false", "-c", "core.askPass=", "-c", "safe.directory=*", "-C", str(repo), *args]
    p = subprocess.run(cmd, capture_output=True, env=git_local._env(_remote_env(cfg)), check=False, timeout=120)  # noqa: S603
    if check and p.returncode != 0:
        err = p.stderr.decode(errors="replace").replace(cfg.token, "***")
        if any(m in err for m in _TLS_MARKERS):
            raise TLSRefused("GitLab certificate does not verify against the configured CA")
        raise GitLabError(f"git {args[0]} failed: {err.strip()[:300]}")
    return p


def ls_remote(repo: Path, cfg: GitLabConfig, ref: str) -> str | None:
    out = _rgit(repo, cfg, "ls-remote", "--", cfg.remote, ref).stdout.decode().split()
    return out[0] if out else None


def fetch_main(repo: Path, cfg: GitLabConfig) -> str:
    """Bring the mirror's main to GitLab's main (protected there: it only moves forward)."""
    _rgit(repo, cfg, "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--update-head-ok", cfg.remote, "+refs/heads/main:refs/heads/main")
    return git_local.head(repo)


def ensure_mirror(root: Path | str, key: str, cfg: GitLabConfig) -> Path:
    r = git_local.repo_path(root, key)
    if not (r / "HEAD").is_file():
        Path(root).mkdir(parents=True, exist_ok=True, mode=0o700)
        r.mkdir(exist_ok=True, mode=0o700)
        git_local._git(r, "init", "-q", "--bare", "-b", "main")
    fetch_main(r, cfg)
    return r


def push(repo: Path, cfg: GitLabConfig, sha: str, ref: str) -> str:
    """Push an existing local commit to a controlled ref. Never forced; returns the remote SHA read back."""
    if not ALLOWED_REF.match(ref or "") or ".." in ref:
        raise Rejected("ref_not_allowed", ref)
    if not _SHA.match(sha or ""):
        raise Rejected("bundle_invalid", "sha must be 40 hex")
    p = _rgit(repo, cfg, "push", "--porcelain", "--no-verify", cfg.remote, f"{sha}:{ref}", check=False)
    if p.returncode != 0:
        out = (p.stdout + p.stderr).decode(errors="replace")
        if "non-fast-forward" in out or "fetch first" in out or "[rejected]" in out:
            raise Rejected("non_fast_forward", ref)
        _rgit(repo, cfg, "push", "--porcelain", "--no-verify", cfg.remote, f"{sha}:{ref}")   # re-raise with classification
    got = ls_remote(repo, cfg, ref)
    if got != sha:
        raise GitLabError(f"read-back of {ref} does not match the pushed commit")
    return sha


def merge_push(repo: Path, cfg: GitLabConfig, candidate_sha: str, target_sha: str, tree: str) -> dict[str, Any]:
    """Protected merge: fast-forward main from target_sha to the validated candidate, then read back SHA and tree.
    Replay-safe: when main already holds the candidate nothing moves and it is reported as merged."""
    if git_local.tree_of(repo, candidate_sha) != tree:
        raise GitError("candidate tree differs from the validated tree")
    cur = fetch_main(repo, cfg)
    if cur == candidate_sha or git_local.contains(repo, candidate_sha):
        return {"merged_sha": candidate_sha, "tree": tree, "target_before": target_sha, "already_merged": True}
    if cur != target_sha:
        raise TargetMoved(cur)
    p = _rgit(repo, cfg, "push", "--porcelain", "--no-verify", cfg.remote, f"{candidate_sha}:refs/heads/main", check=False)
    if p.returncode != 0:
        out = (p.stdout + p.stderr).decode(errors="replace")
        if "non-fast-forward" in out or "fetch first" in out or "[rejected]" in out:
            raise TargetMoved(fetch_main(repo, cfg))
        raise GitLabError(f"merge push failed: {out.replace(cfg.token, '***').strip()[:300]}")
    if ls_remote(repo, cfg, "refs/heads/main") != candidate_sha or fetch_main(repo, cfg) != candidate_sha \
            or git_local.tree_of(repo, "refs/heads/main") != tree:
        raise GitError("read-back after merge does not match the candidate")
    return {"merged_sha": candidate_sha, "tree": tree, "target_before": target_sha, "already_merged": False}
