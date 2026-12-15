"""Canonical JSON and digests (inbox dedup key, idempotency request digest, approval digest)."""
from __future__ import annotations

import hashlib
import json
from typing import Any


def canonical_json(v: Any) -> str:
    """Sorted keys, no whitespace, UTF-8 (non-ASCII kept). Same rule as tests/e2e/support/s1.ts canonicalJson."""
    return json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sha256_hex(v: Any) -> str:
    return hashlib.sha256(canonical_json(v).encode()).hexdigest()
