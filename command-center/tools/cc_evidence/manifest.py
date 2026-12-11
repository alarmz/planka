"""Manifest canonicalisation, schema validation and verifier signature (SPEC §10).

Signature: HMAC-SHA256 over canonical JSON (sorted keys, signature_ref excluded) with a key held only by the
verifier identity. S0 uses a local 0600 key; S4+ moves signing into the protected CI verifier (ADR-0006).
"""
from __future__ import annotations

import hashlib
import hmac
import json
from functools import lru_cache
from pathlib import Path
from typing import Any

import jsonschema
from referencing import Registry, Resource

SCHEMA_DIR = Path(__file__).resolve().parents[2] / "contracts" / "schemas"
SIG_PREFIX = "hmac-sha256:"


def canonical(manifest: dict[str, Any]) -> bytes:
    body = {k: v for k, v in manifest.items() if k != "signature_ref"}
    return json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def sign(manifest: dict[str, Any], key: bytes) -> str:
    return SIG_PREFIX + hmac.new(key, canonical(manifest), hashlib.sha256).hexdigest()


def signature_valid(manifest: dict[str, Any], key: bytes) -> bool:
    ref = manifest.get("signature_ref")
    if not isinstance(ref, str) or not ref.startswith(SIG_PREFIX):
        return False
    return hmac.compare_digest(ref, sign(manifest, key))


@lru_cache(maxsize=1)
def _registry() -> Registry:  # type: ignore[type-arg,unused-ignore]
    reg: Registry = Registry()  # type: ignore[type-arg,unused-ignore]
    for p in SCHEMA_DIR.glob("*.json"):
        s = json.loads(p.read_text())
        res = Resource.from_contents(s)
        reg = reg.with_resource(s["$id"], res).with_resource(p.name, res)
    return reg


def validator(schema_file: str) -> jsonschema.Draft202012Validator:
    schema = json.loads((SCHEMA_DIR / schema_file).read_text())
    return jsonschema.Draft202012Validator(schema, registry=_registry(), format_checker=jsonschema.FormatChecker())


def schema_errors(instance: Any, schema_file: str) -> list[str]:
    return [f"schema: {'/'.join(map(str, e.absolute_path)) or '<root>'}: {e.message}"
            for e in validator(schema_file).iter_errors(instance)]
