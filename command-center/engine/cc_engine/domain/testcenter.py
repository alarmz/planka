"""Test & Evidence Center (ADR-0016, SPEC §3.5/§9/§10): catalog, per-case history, evidence index, quota, retention, reruns.

Writes happen only through the host-side admin (catalog import, run import, retention) and the rerun request API; there is
no API that changes a result or a case's mandatory flag. Every evidence read is authorized by the run's project and audited.
"""
from __future__ import annotations

import hashlib
import json
import re
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from psycopg.types.json import Jsonb

from cc_engine.db.conn import Conn, must
from cc_engine.domain import fleet, service
from cc_engine.domain.errors import ApiError, conflict
from cc_engine.evidence import catalog, intake, policy, store

RERUN_ENVS = ("fake",)  # the isolated fake-profile stack only; sandbox/live wait for approved environments (ADR-0016 §5)
_RERUN_FIELDS = {"case_ids", "commit_sha", "env"}
_CASE = re.compile(r"^[A-Z][0-9]-[0-9]{3}$")
_SHA40 = re.compile(r"^[0-9a-f]{40}$")


# ------------------------------------------------------------------ catalog (§1)
def import_catalog(conn: Conn, catalog_raw: bytes, registry_raw: bytes) -> dict[str, Any]:
    cat, reg = json.loads(catalog_raw), json.loads(registry_raw)
    rows = catalog.merge(cat, reg)
    existing = {r["case_id"]: r["requirement_id"] for r in conn.execute("select case_id, requirement_id from engine.test_cases").fetchall()}
    retired = catalog.check_stable(existing, rows)
    for r in rows:
        conn.execute("""insert into engine.test_cases (case_id, requirement_id, stage, title, mode, profile, required, required_evidence,
                          revision, path, runner, test_nodes, status, catalog_revision, registry_revision)
                        values (%(case_id)s, %(requirement_id)s, %(stage)s, %(title)s, %(mode)s, %(profile)s, %(required)s,
                          %(required_evidence)s, %(revision)s, %(path)s, %(runner)s, %(test_nodes)s, %(status)s, %(catalog_revision)s,
                          %(registry_revision)s)
                        on conflict (case_id) do update set stage = excluded.stage, title = excluded.title, mode = excluded.mode,
                          profile = excluded.profile, required = excluded.required, required_evidence = excluded.required_evidence,
                          revision = excluded.revision, path = excluded.path, runner = excluded.runner, test_nodes = excluded.test_nodes,
                          status = excluded.status,
                          catalog_revision = excluded.catalog_revision, registry_revision = excluded.registry_revision, updated_at = now()""", r)
    if retired:
        conn.execute("update engine.test_cases set status = 'RETIRED', updated_at = now() where case_id = any(%s)", [retired])
    conn.execute("""insert into engine.catalog_imports (catalog_revision, registry_revision, catalog_sha256, registry_sha256, cases)
                    values (%s,%s,%s,%s,%s)""", [cat["catalog_revision"], reg["catalog_revision"], hashlib.sha256(catalog_raw).hexdigest(),
                                                 hashlib.sha256(registry_raw).hexdigest(), len(rows)])
    service.audit(conn, "admin:import-catalog", "catalog.import", "catalog", f"{len(rows)} cases, {len(retired)} retired", None)
    return {"cases": len(rows), "registered": sum(r["status"] == "REGISTERED" for r in rows), "retired": retired}


def registry(conn: Conn) -> dict[str, Any]:
    """OpenAPI listTestCases (test-registry.schema.json): registered executable tests only."""
    imp = conn.execute("select registry_revision from engine.catalog_imports order by id desc limit 1").fetchone()
    rows = conn.execute("select * from engine.test_cases where status = 'REGISTERED' order by case_id").fetchall()
    return {"schema_version": 1, "catalog_revision": imp["registry_revision"] if imp else 1,
            "entries": [{"case_id": r["case_id"], "requirement_id": r["requirement_id"], "executable_path": r["path"], "title": r["title"],
                         "required": r["required"], "profile": r["profile"], "revision": r["revision"], "mode": r["mode"],
                         "runner": r["runner"], "test_nodes": list(r["test_nodes"])} for r in rows]}


# ------------------------------------------------------------------ run index (§2, §7, §8)
def project_bytes(conn: Conn, project_id: Any) -> int:
    r = conn.execute("""select coalesce(sum(b), 0) as used from (select distinct e.sha256, e.bytes as b from engine.evidence e
                          join engine.test_run_links l on l.run_id = e.run_id where l.project_id = %s and e.state = 'stored') x""",
                     [project_id]).fetchone()
    return int(r["used"]) if r else 0


def new_bytes(artifacts: list[dict[str, Any]], stored: set[str]) -> int:
    """What a not yet indexed run adds to a project: each distinct blob once, and nothing for blobs the project already
    stores. The same rule as project_bytes, so a first import and a repeated one see the same level."""
    return sum({a["sha256"]: int(a["bytes"]) for a in artifacts if a["sha256"] not in stored}.values())


def project_blobs(conn: Conn, project_id: Any) -> set[str]:
    return {r["sha256"] for r in conn.execute("""select distinct e.sha256 from engine.evidence e join engine.test_run_links l
                                                 on l.run_id = e.run_id where l.project_id = %s and e.state = 'stored'""",
                                              [project_id]).fetchall()}


class QuotaRefused(ValueError):  # noqa: N818 - a refusal, raised to roll back the import
    def __init__(self, project_id: Any, level: str) -> None:
        super().__init__("evidence quota >= 95%: optional evidence is not stored (required evidence still is)")
        self.project_id, self.level = project_id, level


def quota_attention(conn: Conn, project_id: Any, level: str) -> None:
    fleet.raise_attention(conn, f"project:{project_id}:evidence_quota_{level}", "critical" if level == "critical" else "warning",
                          f"evidence storage at {level} level ({'>= 95%' if level == 'critical' else '>= 80%'} of the project quota)",
                          project_id=project_id)


def index_run(conn: Conn, run_dir: Path, m: dict[str, Any], project_id: Any, store_root: Path,
              verify_errors: list[str] | None = None) -> dict[str, Any]:
    """After the signature verified (importer): per-case results, intact evidence copied by hash, retention, project quota.
    `verify_errors` are the verifier's artifact-level findings; any of them makes the run EVIDENCE_INCOMPLETE."""
    verify_errors = verify_errors or []
    run_id = m["run_id"]
    finished = m.get("finished_at")
    fin = datetime.fromisoformat(finished.replace("Z", "+00:00")) if finished else datetime.now(UTC)
    good, problems = intake.classify(run_dir, m["artifacts"])  # ADR-0016 §9: only intact files are stored
    need = {r["case_id"]: list(r["required_evidence"]) for r in conn.execute(
        "select case_id, required_evidence from engine.test_cases where case_id = any(%s)", [[x["case_id"] for x in m["results"]]]).fetchall()}
    have: dict[str, set[str]] = {}
    for a in good:
        if a.get("case_id"):
            have.setdefault(a["case_id"], set()).add(a["type"])
    statuses = intake.case_statuses(m["results"], have, need, findings=verify_errors)
    for r in m["results"]:
        conn.execute("""insert into engine.test_results (run_id, case_id, status, attempt, candidate_sha, commit_sha, env_digest, finished_at)
                        values (%s,%s,%s,%s,%s,%s,%s,%s) on conflict do nothing""",
                     [run_id, r["case_id"], statuses[r["case_id"]], r.get("attempt", 0), m.get("candidate_sha"), m["commit_sha"],
                      m.get("env_digest"), fin])
    if problems or verify_errors or any(statuses[r["case_id"]] != r["status"] for r in m["results"]):
        conn.execute("update engine.test_runs set status = 'EVIDENCE_INCOMPLETE', evidence_problems = %s where run_id = %s",
                     [Jsonb({"artifacts": problems, "verifier": verify_errors[:50]}), run_id])
    indexed = bool(conn.execute("select 1 from engine.evidence where run_id = %s limit 1", [run_id]).fetchone())
    q = conn.execute("select evidence_quota_bytes from engine.projects where id = %s", [project_id]).fetchone()
    limit = int(q["evidence_quota_bytes"]) if q else 0
    # the run is already linked to the project: an indexed run is counted by project_bytes, a new one is added here
    used = project_bytes(conn, project_id) + (0 if indexed else new_bytes(m["artifacts"], project_blobs(conn, project_id)))
    level = policy.quota_level(used, limit)
    required = bool(conn.execute("select 1 from engine.test_cases where case_id = any(%s) and required", [[r["case_id"] for r in m["results"]]]).fetchone())
    if level != "ok":
        quota_attention(conn, project_id, level)
    if not policy.quota_allows(level, required=required):
        raise QuotaRefused(project_id, level)
    if indexed:
        return {"evidence": "already indexed", "quota": level}
    if level == "critical":  # >= 95%: only the evidence of required cases (and run-level files) is stored
        req = {r["case_id"] for r in conn.execute("select case_id from engine.test_cases where case_id = any(%s) and required",
                                                  [[x["case_id"] for x in m["results"]]]).fetchall()}
        good = [a for a in good if not a.get("case_id") or a["case_id"] in req]
    status = statuses
    rerun = bool(conn.execute("select 1 from engine.rerun_jobs where id = %s", [run_id]).fetchone())
    gate_run = m.get("stage", "").startswith("S") and not m.get("task_id") and not rerun  # a rerun is never gate evidence
    for a in good:
        src = (run_dir / a["relpath"]).resolve()
        store.put(store_root, src, a["sha256"], int(a["bytes"]))
        st = status.get(a.get("case_id") or "", m.get("verdict", "PASS"))
        conn.execute("""insert into engine.evidence (run_id, artifact_id, case_id, type, relpath, sha256, bytes, sensitivity, retention_until)
                        values (%s,%s,%s,%s,%s,%s,%s,%s,%s) on conflict do nothing""",
                     [run_id, a["id"], a.get("case_id"), a["type"], a["relpath"], a["sha256"], a["bytes"], a.get("sensitivity"),
                      policy.retention_until(fin, st, stage_gate=gate_run)])
    return {"evidence": len(m["artifacts"]), "quota": level}


# ------------------------------------------------------------------ queries (§4)
def cases(conn: Conn, user: dict[str, Any], f: dict[str, str | None]) -> dict[str, Any]:
    rows = conn.execute("select * from engine.test_cases order by case_id").fetchall()
    res = conn.execute("""select distinct on (case_id) case_id, status, run_id, commit_sha, candidate_sha, finished_at from engine.test_results
                           where run_id in (
                              select l.run_id from engine.test_run_links l join engine.project_grants g
                              on g.project_id = l.project_id where g.user_id = %s) order by case_id, finished_at desc nulls last""", [user["id"]]).fetchall()
    latest = {r["case_id"]: r for r in res}
    hist = _histories(conn, user)
    items = []
    for c in rows:
        last = latest.get(c["case_id"])
        flaky = policy.flaky_state(hist.get(c["case_id"], []))
        item = {"case_id": c["case_id"], "requirement_id": c["requirement_id"], "stage": c["stage"], "title": c["title"], "mode": c["mode"],
                "required": c["required"], "status": c["status"], "path": c["path"], "revision": c["revision"],
                "flaky": flaky, "blocking": flaky == "FLAKY",
                "last": None if not last else {"status": last["status"], "run_id": str(last["run_id"]), "commit_sha": last["commit_sha"],
                                               "candidate_sha": last["candidate_sha"], "finished_at": service.iso(last["finished_at"])}}
        if (not f.get("stage") or c["stage"] == f["stage"]) and (not f.get("requirement") or c["requirement_id"] == f["requirement"]) \
                and (not f.get("status") or (last and last["status"] == f["status"]) or c["status"] == f["status"]) \
                and (not f.get("commit") or (last and str(last["commit_sha"]).startswith(str(f["commit"])))):
            items.append(item)
    cov = catalog.coverage([dict(r) for r in rows if r["status"] != "RETIRED"], {k: v["status"] for k, v in latest.items()})
    imp = conn.execute("select * from engine.catalog_imports order by id desc limit 1").fetchone()
    return {"items": items, "coverage": cov, "uncovered_requirements": catalog.uncovered(cov),
            "catalog_revision": imp["catalog_revision"] if imp else None, "registry_revision": imp["registry_revision"] if imp else None}


def _histories(conn: Conn, user: dict[str, Any], case_id: str | None = None) -> dict[str, list[dict[str, Any]]]:
    rows = conn.execute("""select case_id, status, candidate_sha, env_digest, finished_at from engine.test_results
                            where run_id in (
                              select l.run_id from engine.test_run_links l join engine.project_grants g
                              on g.project_id = l.project_id where g.user_id = %s) and (%s::text is null or case_id = %s::text)""",
                        [user["id"], case_id, case_id]).fetchall()
    out: dict[str, list[dict[str, Any]]] = {}
    for r in rows:
        out.setdefault(r["case_id"], []).append({"status": r["status"], "candidate_sha": r["candidate_sha"] or "",
                                                 "env_digest": r["env_digest"] or "", "at": r["finished_at"] or datetime.min.replace(tzinfo=UTC)})
    return out


def case_history(conn: Conn, user: dict[str, Any], case_id: str) -> dict[str, Any]:
    c = conn.execute("select * from engine.test_cases where case_id = %s", [case_id]).fetchone()
    if not c:
        raise ApiError(404, "not_found", "test case not found")
    rows = conn.execute("""select r.*, t.stage, t.status as run_verdict from engine.test_results r join engine.test_runs t on t.run_id = r.run_id
                            where r.case_id = %s and r.run_id in (
                              select l.run_id from engine.test_run_links l join engine.project_grants g
                              on g.project_id = l.project_id where g.user_id = %s) order by r.finished_at asc nulls first""",
                        [case_id, user["id"]]).fetchall()
    runs = [{"run_id": str(r["run_id"]), "status": r["status"], "attempt": r["attempt"], "commit_sha": r["commit_sha"],
             "candidate_sha": r["candidate_sha"], "env_digest": r["env_digest"], "stage": r["stage"], "finished_at": service.iso(r["finished_at"])}
            for r in rows]
    flaky = policy.flaky_state(_histories(conn, user, case_id).get(case_id, []))
    return {"case": {k: c[k] for k in ("case_id", "requirement_id", "stage", "title", "mode", "required", "status", "path", "revision")},
            "runs": runs, "flaky": flaky, "blocking": flaky == "FLAKY"}


def evidence_items(conn: Conn, run: dict[str, Any]) -> dict[str, Any]:
    rows = conn.execute("select * from engine.evidence where run_id = %s order by case_id, artifact_id", [run["run_id"]]).fetchall()
    have: dict[str, set[str]] = {}
    for e in rows:
        if e["state"] == "stored" and e["case_id"]:
            have.setdefault(e["case_id"], set()).add(e["type"])
    need = {r["case_id"]: set(r["required_evidence"]) for r in
            conn.execute("select case_id, required_evidence from engine.test_cases where case_id = any(%s)", [list(run["case_ids"])]).fetchall()}
    incomplete = {cid: sorted(req - have.get(cid, set())) for cid, req in need.items() if req - have.get(cid, set())}
    return {"items": [{"id": str(e["id"]), "artifact_id": e["artifact_id"], "case_id": e["case_id"], "type": e["type"], "relpath": e["relpath"],
                       "sha256": e["sha256"], "bytes": e["bytes"], "state": e["state"], "retention_until": service.iso(e["retention_until"]),
                       "legal_hold": e["legal_hold"]} for e in rows],
            "evidence_incomplete": incomplete, "problems": (run.get("evidence_problems") or {}).get("artifacts", {}),
            "status": "EVIDENCE_INCOMPLETE" if incomplete or run.get("evidence_problems") else "COMPLETE"}


def evidence_for(conn: Conn, user: dict[str, Any], evidence_id: Any) -> dict[str, Any] | None:
    return conn.execute("""select e.* from engine.evidence e where e.id = %s and e.run_id in (
                              select l.run_id from engine.test_run_links l join engine.project_grants g
                              on g.project_id = l.project_id where g.user_id = %s)""",
                        [evidence_id, user["id"]]).fetchone()


# ------------------------------------------------------------------ reruns (§5; OpenAPI createTestRun / TestRunRequest)
def request_rerun(conn: Conn, user: dict[str, Any], body: dict[str, Any]) -> dict[str, Any]:
    """Queue registered tests at a commit the user can already see; no shell, no free-form field. The new run's id is
    allocated now (TestRun status NOT_RUN) and the verification worker produces exactly that run; history is never replaced."""
    extra = set(body) - _RERUN_FIELDS
    if extra:
        raise ApiError(422, "validation_error", f"only registered test ids, a commit and an env may be chosen; refused: {sorted(extra)}")
    ids = body.get("case_ids")
    if not isinstance(ids, list) or not ids or len(ids) > 50 or not all(isinstance(i, str) and _CASE.match(i) for i in ids):
        raise ApiError(422, "validation_error", "case_ids: 1..50 case ids")
    if body.get("env") not in ("fake", "sandbox", "live"):
        raise ApiError(422, "validation_error", "env must be fake, sandbox or live")
    if body["env"] not in RERUN_ENVS:
        raise conflict("env_unavailable", f"no approved {body['env']} environment for reruns yet (BLOCKED, not skipped)")
    sha = str(body.get("commit_sha") or "")
    if not _SHA40.match(sha):
        raise ApiError(422, "validation_error", "commit_sha must be a 40-hex commit")
    reg = {r["case_id"] for r in conn.execute("select case_id from engine.test_cases where case_id = any(%s) and status = 'REGISTERED'",
                                              [ids]).fetchall()}
    if set(ids) - reg:
        raise ApiError(422, "validation_error", f"not registered executable tests: {sorted(set(ids) - reg)}")
    p = conn.execute("""select l.project_id, g.role from engine.test_runs r join engine.test_run_links l on l.run_id = r.run_id
                        join engine.project_grants g on g.project_id = l.project_id and g.user_id = %s
                        where r.commit_sha = %s order by (g.role in ('owner', 'operator')) desc limit 1""", [user["id"], sha]).fetchone()
    if not p:
        raise conflict("unknown_commit", "rerun only a commit that already has a run you can see")
    if p["role"] not in ("owner", "operator"):
        raise ApiError(403, "forbidden", "an operator or owner of the project may request a rerun")
    actor = f"user:{user['username']} (role {p['role']})"
    j = must(conn.execute("""insert into engine.rerun_jobs (project_id, case_ids, commit_sha, env, requested_by) values (%s,%s,%s,%s,%s)
                             returning *""", [p["project_id"], sorted(set(ids)), sha, body["env"], actor]).fetchone())
    service.audit(conn, actor, "rerun.request", f"run:{j['id']}", f"{','.join(j['case_ids'])} @ {sha[:12]} env={body['env']}", None)
    return rerun_json(j)


def rerun_json(j: dict[str, Any]) -> dict[str, Any]:
    status = "NOT_RUN" if j["state"] in ("queued", "running") else "INFRA_ERROR" if j["state"] == "failed" else "NOT_RUN"
    return {"run_id": str(j["id"]), "case_ids": list(j["case_ids"]), "status": status, "commit_sha": j["commit_sha"],
            "candidate_sha": None, "retry_index": 0, "state": j["state"], "env": j["env"], "requested_by": j["requested_by"],
            "detail": j["detail"], "created_at": service.iso(j["created_at"])}


def pending_reruns(conn: Conn, user: dict[str, Any]) -> list[dict[str, Any]]:
    rows = conn.execute("""select j.* from engine.rerun_jobs j join engine.project_grants g on g.project_id = j.project_id and g.user_id = %s
                           where j.state <> 'done' order by j.created_at desc limit 100""", [user["id"]]).fetchall()
    return [rerun_json(r) for r in rows]


# ------------------------------------------------------------------ retention (§8)
PENDING_STATES = ("WAIT_APPROVAL", "REVIEW_QUEUED", "REVIEWING", "VALIDATION_QUEUED", "VALIDATING", "MERGE_PENDING")


def retention_cleanup(conn: Conn, store_root: Path, now: datetime, actor: str, project_id: str | None = None) -> dict[str, Any]:
    """Delete only expired, unheld evidence of no pending candidate; keep the metadata as `expired`; audit every deletion."""
    pending = {r["candidate_sha"] for r in conn.execute(
        "select candidate_sha from engine.tasks where state = any(%s) and candidate_sha is not null", [list(PENDING_STATES)]).fetchall()}
    rows = conn.execute("""select e.*, t.candidate_sha, exists (select 1 from engine.test_run_links l join engine.tasks k on k.id = l.task_id
                              where l.run_id = e.run_id and k.state = any(%s)) as pending
                           from engine.evidence e join engine.test_runs t on t.run_id = e.run_id
                           where e.state = 'stored' and e.retention_until <= %s
                             and (%s::uuid is null or e.run_id in (select run_id from engine.test_run_links where project_id = %s::uuid))
                           for update of e""", [list(PENDING_STATES), now, project_id, project_id]).fetchall()
    hist: dict[str, list[dict[str, Any]]] = {}
    for r in conn.execute("select case_id, status, candidate_sha, env_digest, finished_at from engine.test_results").fetchall():
        hist.setdefault(r["case_id"], []).append({"status": r["status"], "candidate_sha": r["candidate_sha"] or "",
                                                  "env_digest": r["env_digest"] or "", "at": r["finished_at"] or datetime.min.replace(tzinfo=UTC)})
    flaky = {c for c, h in hist.items() if policy.flaky_state(h) == "FLAKY"}  # every project: the failing evidence stays (SPEC §9)
    ids = policy.cleanup_plan([dict(r) for r in rows], now, pending_candidates=pending, flaky_cases=flaky)
    by = {str(r["id"]): r for r in rows}
    for i in ids:
        e = by[i]
        conn.execute("update engine.evidence set state = 'expired', expired_at = %s where id = %s", [now, e["id"]])
        still = conn.execute("select 1 from engine.evidence where sha256 = %s and state = 'stored' limit 1", [e["sha256"]]).fetchone()
        if not still:
            store.path_for(store_root, e["sha256"]).unlink(missing_ok=True)
        service.audit(conn, actor, "evidence.expire", f"evidence:{e['id']}", f"run {e['run_id']} {e['type']} {e['sha256'][:12]}", None)
    return {"expired": len(ids), "kept": len(rows) - len(ids)}


def set_hold(conn: Conn, run_id: str, hold: bool, actor: str) -> int:
    n = conn.execute("update engine.evidence set legal_hold = %s where run_id = %s", [hold, run_id]).rowcount
    service.audit(conn, actor, "evidence.hold" if hold else "evidence.release", f"run:{run_id}", f"{n} items", None)
    return n
