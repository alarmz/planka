"""Content-addressed evidence store and how it is served (ADR-0016 §2-§3, SPEC §3.5).

Artifacts are copied once, after the manifest verified, to `<root>/<sha[:2]>/<sha256>`; a blob is only ever addressed by its
hash, never by a path from a request. Untrusted HTML/trace/zip are always downloads under a sandbox CSP, so a report never
runs in the main origin; media is inline (for playback) but still sandboxed and never sniffed.
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil
import stat
import tempfile
from pathlib import Path

_SHA = re.compile(r"^[0-9a-f]{64}$")
_RANGE = re.compile(r"^bytes=(\d*)-(\d*)$")
SANDBOX = "sandbox; default-src 'none'; media-src 'self'; img-src 'self'"
_MEDIA = {"video": "video/webm", "final_screenshot": "image/png", "checkpoint_screenshot": "image/png", "screenshot": "image/png"}
_TEXT = {"assertion_result", "command_log", "service_log", "junit", "results_json", "app_log", "runner_log"}


class RangeNotSatisfiable(ValueError):
    pass


def path_for(root: Path | str, sha256: str) -> Path:
    if not _SHA.match(sha256 or ""):
        raise ValueError("evidence is addressed by a lowercase sha256 only")
    return Path(root) / sha256[:2] / sha256


def _digest(p: Path) -> tuple[str, int]:
    h, n = hashlib.sha256(), 0
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
            n += len(chunk)
    return h.hexdigest(), n


def verify(p: Path, sha256: str) -> bool:
    try:
        return _digest(p)[0] == sha256
    except OSError:
        return False


def put(root: Path | str, src: Path, sha256: str, size: int) -> Path:
    """Copy `src` into the store after checking it is a regular file with exactly that hash and size (idempotent)."""
    dest = path_for(root, sha256)
    st = os.lstat(src)
    if not stat.S_ISREG(st.st_mode):
        raise ValueError(f"{src.name}: not a regular file")
    if dest.is_file():
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
    fd, tmp = tempfile.mkstemp(dir=dest.parent, prefix=".in-")
    try:
        with os.fdopen(fd, "wb") as out, open(src, "rb") as f:  # noqa: PTH123
            shutil.copyfileobj(f, out, 1 << 20)
        got, n = _digest(Path(tmp))
        if got != sha256 or n != size:
            raise ValueError(f"{src.name}: content does not match the manifest (sha256/size)")
        os.chmod(tmp, 0o444)  # noqa: PTH101
        os.replace(tmp, dest)  # noqa: PTH105
    finally:
        if os.path.exists(tmp):  # noqa: PTH110
            os.unlink(tmp)  # noqa: PTH108
    return dest


def parse_range(header: str | None, size: int) -> tuple[int, int] | None:
    """One `bytes=` range (RFC 9110) -> inclusive (start, end); None = whole file. Multi-ranges are refused."""
    if header is None:
        return None
    m = _RANGE.match(header.strip())
    if not m or size <= 0:
        raise RangeNotSatisfiable(header)
    a, b = m.group(1), m.group(2)
    if a == "" and b == "":
        raise RangeNotSatisfiable(header)
    if a == "":
        n = int(b)
        if n == 0:
            raise RangeNotSatisfiable(header)
        return max(0, size - n), size - 1
    start = int(a)
    end = size - 1 if b == "" else min(int(b), size - 1)
    if start >= size or (b != "" and int(b) < start):
        raise RangeNotSatisfiable(header)
    return start, end


def content_headers(etype: str, filename: str) -> dict[str, str]:
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", filename)[:100] or "evidence"
    base = {"Content-Security-Policy": SANDBOX, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store",
            "Cross-Origin-Resource-Policy": "same-origin"}
    if etype in _MEDIA:
        return {**base, "Content-Type": _MEDIA[etype], "Content-Disposition": f'inline; filename="{safe}"'}
    if etype in _TEXT:
        return {**base, "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": f'inline; filename="{safe}"'}
    ctype = "application/zip" if etype in ("zip", "trace") and safe.endswith(".zip") else "application/octet-stream"
    return {**base, "Content-Type": ctype, "Content-Disposition": f'attachment; filename="{safe}"'}
