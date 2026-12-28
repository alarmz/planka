"""ADR-0027 §7: the end of a failed CI job's log, made fit to store and to show to a model.

GitLab frames every line (`<timestamp> 01O `), marks sections and colours the text; a job log may also echo a secret the
project printed by mistake. `clean` removes all of that and keeps the end, where the failure is."""
from __future__ import annotations

import re

MAX_CHARS = 6000
_ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_FRAME = re.compile(r"^\d{4}-\d\d-\d\dT[\d:.]+Z \d\d[OE][ +]?")
_SECTION = re.compile(r"^section_(start|end):\d+:([A-Za-z0-9_.\-]+)")
_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
_SECRETS = [
    re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}"),
    re.compile(r"glpat-[A-Za-z0-9_\-]{16,}"),
    re.compile(r"glcbt-[A-Za-z0-9_\-]{16,}"),
    re.compile(r"sk-(?:ant-)?[A-Za-z0-9_\-]{16,}"),
    re.compile(r"xox[abprs]-[A-Za-z0-9\-]{10,}"),
    re.compile(r"AKIA[0-9A-Z]{16}"),
    re.compile(r"(?i)bearer\s+[A-Za-z0-9._\-]{12,}"),
    re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----", re.S),
    re.compile(r"eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}"),
    re.compile(r"(?i)(https?://)[^/\s:@]+:[^/\s@]+@"),
    # Notion integration tokens (ADR-0025 §2.1): letters and digits only after the prefix, so `secret_rotation_days` is text
    re.compile(r"\bntn_[A-Za-z0-9]{30,}"),
    re.compile(r"\bsecret_[A-Za-z0-9]{40,}"),
]
_KEY_VALUE = re.compile(r"""(?ix)
    (["']?[A-Za-z0-9_.\-]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|credential)s?["']?\s*[=:]\s*)
    (["']?)(?!(?:\d+(?:\.\d+)?|true|false|null)\b)[^\s"',;}]+""")


def redact(text: str) -> str:
    for p in _SECRETS:
        text = p.sub("[REDACTED]", text)
    return _KEY_VALUE.sub(lambda m: f"{m.group(1)}{m.group(2)}[REDACTED]", text)


def combine(jobs: list[dict[str, str]]) -> tuple[str, str]:
    """(job names, log) for the failed jobs of one pipeline: each job gets an equal share of MAX_CHARS, under its own heading
    when there is more than one. Jobs whose cleaned log is empty are left out."""
    kept = [(j["job"][:80], j["trace"]) for j in jobs if clean(j["trace"], 200)]
    if not kept:
        return "", ""
    if len(kept) == 1:
        return kept[0][0], clean(kept[0][1])
    share = MAX_CHARS // len(kept)
    return ", ".join(n for n, _ in kept), "\n\n".join(f"== job `{n}` ==\n{clean(t, share)}" for n, t in kept)


def clean(trace: str, limit: int = MAX_CHARS) -> str:
    """The script part of a job trace (everything, when the trace has no sections), cleaned, at most `limit` characters from its end."""
    lines: list[str] = []
    for raw in trace.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = _CONTROL.sub("", _ANSI.sub("", _FRAME.sub("", raw))).rstrip()
        m = _SECTION.match(line)
        if m:
            if m.group(1) == "start" and m.group(2) == "step_script":
                lines = []  # what came before is the runner preparing itself
            continue
        lines.append(line)
    text = redact("\n".join(lines).strip("\n"))
    if len(text) > limit:
        text = text[-limit:]
        text = text[text.find("\n") + 1:] if "\n" in text else text
    return text
