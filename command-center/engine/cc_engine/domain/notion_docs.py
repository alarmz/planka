"""Allowlisted document projections. Never load blobs, raw manifests or runner output."""

import hashlib
import json
import os
import re
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from cc_engine.db.conn import Conn
from cc_engine.domain.attachments import secret_scan
from cc_engine.domain.errors import ApiError, not_found

Row = dict[str, Any]
ADR = Path(__file__).resolve().parents[3] / "docs/adr"
RESTRICTED = re.compile(
    r"(?P<notion>\b(?:ntn_|secret_)[\w-]{10,})"
    r"""|(?P<credential>(?:password|token|api[_ -]?key)["']?\s*"""
    r"""(?:=|:(?!\s*[a-z]+\s+\S))\s*["']?[a-z0-9_+./~@!#$%&*=-]{7,})"""
    r"|(?P<bearer>bearer\s+[\w.-]{10,})|(?P<diff>diff --git )",
    re.IGNORECASE | re.ASCII,
)


def adr_directory() -> Path:
    directory = Path(os.getenv("CC_ADR_DIR") or ADR)
    if not directory.is_dir():
        raise ApiError(503, "adr_directory_unavailable", "ADR directory unavailable. Check CC_ADR_DIR and the server image.")
    return directory


def adr_choices() -> list[str]:
    return sorted(p.name for p in adr_directory().glob("ADR-*.md") if re.fullmatch(r"ADR-\d{4}-[\w.-]+\.md", p.name) and p.is_file() and not p.is_symlink())


def scan(text: str) -> None:
    for number, line in enumerate(text.splitlines(), 1):
        match = RESTRICTED.search(line)
        rule = match.lastgroup if match else None
        if not rule and secret_scan(line.encode()):
            rule = "secret_scan"
        if rule:
            raise ApiError(422, "secret_detected", f"Refused export of suspected secret or restricted content ({rule}, line {number})",
                           {"rule": rule, "line": number})


def segments(text: str) -> Iterator[Row]:
    # The UTF-16 limit also bounds the number of code points.
    start = units = 0
    for index, char in enumerate(text):
        width = 2 if ord(char) > 0xFFFF else 1
        if units + width > 2000:
            yield {"type": "text", "text": {"content": text[start:index]}}
            start, units = index, 0
        units += width
    if text:
        yield {"type": "text", "text": {"content": text[start:]}}


def rich(text: str) -> list[Row]:
    return list(segments(text))


def batches(text: str) -> Iterator[list[Row]]:
    group: list[Row] = []
    size = 0
    for segment in segments(text):
        block = {"object": "block", "type": "paragraph", "paragraph": {"rich_text": [segment]}}
        n = len(json.dumps(block).encode())
        if len(group) == 100 or size + n > 480000:
            yield group
            group, size = [], 0
        group.append(block)
        size += n
    if group:
        yield group


def render(kind: str, r: Row) -> Row:
    fields: Row = {"link": r["link"]} if r["link"] else {}
    if kind == "spec":
        fields.update(proposal=r["proposal"], approver=r.get("approver"), decided_at=r.get("decided_at"))
    elif kind == "task":
        for name in ("mr", "commit", "verdicts", "questions", "requirement_ids"):
            fields[name] = r.get(name)
    elif kind == "run":
        if r["link"]:
            fields["evidence_links"] = r.get("evidence_links", [])
        fields.update(verdict=r["status"], results=[[x["case_id"], x["status"]] for x in r["results"]])
    text = r["title"] + "\n" + json.dumps(fields, ensure_ascii=False, default=str, indent=2)
    if kind in ("spec", "adr"):
        text += "\n" + r["content_markdown"]
    scan(text)
    scan(str(r.get("revision", "")))
    scan(r.get("status", ""))
    return {"title": r["title"], "link": r["link"], "version": str(r.get("revision", "")), "status": r.get("status", ""), "text": text}


def read(conn: Conn, pid: str, kind: str, doc: str, url: str) -> Row:
    row: Row | None = None
    if kind == "adr":
        path = adr_directory() / doc
        if doc in adr_choices():
            row = dict(title=doc, content_markdown=path.read_text(), link=f"{url}/projects/{pid}")
    elif kind == "spec":
        row = conn.execute(
            """select s.title,r.spec_id,r.content_markdown,r.proposal,r.revision,r.status,a.approver,a.decided_at
            from engine.spec_revisions r join engine.specs s on s.id=r.spec_id join engine.approvals a on a.id=r.approval_id
            where r.id=%s and r.project_id=%s and r.status in ('approved','superseded')""",
            [doc, pid],
        ).fetchone()
        if row:
            row["link"] = f"{url}/specs/{row['spec_id']}"
    elif kind == "task":
        row = conn.execute(
            """select title,state as status,version as revision,requirement_ids,merge_result->>'merged_sha' as sha,
            (select result->>'web_url' from engine.git_ops where task_id=t.id and kind='ensure_mr' and state='done'
             order by created_at desc limit 1) as mr from engine.tasks t where id=%s and project_id=%s and state='DONE'""",
            [doc, pid],
        ).fetchone()
        if row:
            row["link"] = f"{url}/projects/{pid}/tasks/{doc}"
            row["commit"] = (row["mr"].split("/-/")[0] + "/-/commit/" + row["sha"]) if row["mr"] and row["sha"] else row["sha"]
            row["questions"] = conn.execute("select prompt,options,answer from engine.task_questions where task_id=%s order by asked_at,id", [doc]).fetchall()
            row["verdicts"] = conn.execute(
                """select stage_kind,verdict from engine.attempts where task_id=%s
                and verdict is not null order by stage_kind,seq""",
                [doc],
            ).fetchall()
    elif kind == "run":
        row = conn.execute(
            """select stage as title,status,commit_sha as revision from engine.test_runs join engine.test_run_links using(run_id)
            where run_id=%s and project_id=%s""",
            [doc, pid],
        ).fetchone()
        if row:
            row["link"] = f"{url}/test-runs/{doc}"
            row["evidence_links"] = [
                f"{url}/api/v1/evidence/{item['id']}/content"
                for item in conn.execute("select id from engine.evidence where run_id=%s and state='stored' order by id", [doc]).fetchall()
            ]
            row["results"] = conn.execute("select case_id,status from engine.test_results where run_id=%s order by case_id", [doc]).fetchall()
    if not row:
        raise not_found("archivable document")
    if not url:
        row["link"] = ""
    return render(kind, row)


def payload(conn: Conn, settings: Row, kind: str, doc: str, url: str, stamp: str) -> Row:
    pid = str(settings["project_id"])
    data = read(conn, pid, kind, doc, url.rstrip("/"))
    project = settings["name"]
    scan(project)
    identity = [data, project, str(settings["destination"]), settings["kind"], settings.get("title_column")]
    digest = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    database = settings["kind"] == "database"
    props: Row = {(settings.get("title_column") or "標題") if database else "title": {"title": rich(data["title"])}}
    if database:
        for k, v in (("類型", kind), ("專案", project), ("版本", data["version"]), ("狀態", data["status"])):
            props[k] = {"rich_text": rich(v)}
        if data["link"]:
            props["Command Center"] = {"url": data["link"]}
        props["歸檔時間"] = {"date": {"start": stamp}}
    return {"digest": digest, "parent": {settings["kind"] + "_id": str(settings["destination"])}, "properties": props, "batches": list(batches(data["text"]))}
