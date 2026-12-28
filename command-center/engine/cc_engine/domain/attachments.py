"""Attachments (SPEC §3.4, ADR-0012 §8): size/type limits by magic bytes, sanitized names, secret scan, project ACL,
hash re-verified on every read. Bytes live in CC_ATTACHMENT_DIR/<uuid> (0600); the stored name is display-only."""
from __future__ import annotations

import hashlib
import os
import re
import unicodedata
import uuid
from pathlib import Path
from typing import Any

from cc_engine.db.conn import Conn, must
from cc_engine.domain import access, service
from cc_engine.domain.errors import ApiError, not_found

MAX_BYTES = 5 * 1024 * 1024
MAX_NAME = 120
TEXT_TYPES = ("text/plain", "text/markdown")
INLINE_TYPES = ("image/png", "image/jpeg", "image/gif", "image/webp")
_BAD = re.compile(r'[\x00-\x1f\x7f/\\:*?"<>|]')
_SECRETS = [re.compile(p) for p in (rb"glpat-[A-Za-z0-9_-]{20,}", rb"sk-ant-[A-Za-z0-9_-]{10,}", rb"ghp_[A-Za-z0-9]{36}",
                                     rb"AKIA[0-9A-Z]{16}", rb"-----BEGIN [A-Z ]*PRIVATE KEY-----",
                                     rb"\bntn_[A-Za-z0-9]{30,}", rb"\bsecret_[A-Za-z0-9]{40,}")]   # Notion tokens


class AttachmentRejected(ApiError):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(status, code, message)


def sanitize_filename(raw: str) -> str:
    base = re.split(r"[/\\]", unicodedata.normalize("NFC", raw or ""))[-1]
    name = _BAD.sub("", base).strip().lstrip(". ").strip()
    if not name:
        return "attachment"
    if len(name) > MAX_NAME:
        stem, dot, ext = name.rpartition(".")
        ext = ext[:10] if dot and 0 < len(ext) <= 10 else ""
        name = (stem if ext else name)[: MAX_NAME - (len(ext) + 1 if ext else 0)] + (f".{ext}" if ext else "")
    return name


def _magic(data: bytes) -> str | None:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"%PDF-"):
        return "application/pdf"
    return None


def sniff(data: bytes, declared: str) -> str:
    """The accepted content type, or AttachmentRejected (415). Declared and actual type must agree."""
    declared = (declared or "").split(";")[0].strip().lower()
    found = _magic(data)
    if declared in TEXT_TYPES:
        if found is not None or b"\x00" in data:
            raise AttachmentRejected(415, "type_mismatch", "declared text but the content is binary")
        try:
            data.decode("utf-8")
        except UnicodeDecodeError:
            raise AttachmentRejected(415, "type_mismatch", "text attachments must be UTF-8") from None
        return declared
    if declared not in (*INLINE_TYPES, "application/pdf"):
        raise AttachmentRejected(415, "unsupported_type", f"type {declared or 'unknown'} is not allowed")
    if found != declared:
        raise AttachmentRejected(415, "type_mismatch", f"declared {declared} but the content is {found or 'something else'}")
    return declared


def secret_scan(data: bytes) -> bool:
    return any(p.search(data) for p in _SECRETS)


def _dir() -> Path:
    return Path(os.environ.get("CC_ATTACHMENT_DIR", "/data/attachments"))


def attachment_json(a: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(a["id"]), "project_id": str(a["project_id"]), "filename": a["filename"], "content_type": a["content_type"],
            "bytes": a["bytes"], "sha256": a["sha256"], "sensitivity": a["sensitivity"], "created_at": service.iso(a["created_at"])}


def store(conn: Conn, user: dict[str, Any], project_id: Any, raw_name: str, declared: str, data: bytes, cid: str) -> dict[str, Any]:
    access.require(conn, user, project_id, "operator")
    name = sanitize_filename(raw_name)
    if len(data) > MAX_BYTES:
        raise AttachmentRejected(413, "too_large", f"{name}: larger than {MAX_BYTES // (1024 * 1024)} MiB")
    try:
        ctype = sniff(data, declared)
    except AttachmentRejected as e:
        raise AttachmentRejected(e.status, e.code, f"{name}: {e.message}") from None
    aid = uuid.uuid4()
    sensitivity = "secret" if secret_scan(data) else "normal"
    d = _dir()
    d.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(d / str(aid), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    a = must(conn.execute("""insert into engine.attachments (id, project_id, filename, content_type, bytes, sha256, storage_key, sensitivity, created_by)
                             values (%s,%s,%s,%s,%s,%s,%s,%s,%s) returning *""",
                          [aid, project_id, name, ctype, len(data), hashlib.sha256(data).hexdigest(), str(aid), sensitivity, user["id"]]).fetchone())
    service.audit(conn, f"user:{user['username']}", "attachment.upload", f"attachment:{aid}", sensitivity, cid)
    return attachment_json(a)


def read(conn: Conn, user: dict[str, Any], att_id: Any) -> tuple[dict[str, Any], bytes]:
    a = conn.execute("select * from engine.attachments where id = %s", [att_id]).fetchone()
    if not a:
        raise not_found("attachment")
    access.require(conn, user, a["project_id"], "viewer", "attachment")
    p = _dir() / str(uuid.UUID(str(a["storage_key"])))  # storage key is a UUID, never a path from user input
    try:
        data = p.read_bytes()
    except OSError:
        raise ApiError(500, "artifact_tampered", "attachment bytes are missing") from None
    if hashlib.sha256(data).hexdigest() != a["sha256"]:
        raise ApiError(500, "artifact_tampered", "attachment hash does not match its record")
    return a, data
