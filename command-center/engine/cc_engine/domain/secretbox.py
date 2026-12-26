"""Authenticated storage for the Notion integration."""

import os
import stat
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM


def load(path: Path) -> bytes:
    try:
        with path.open("rb") as f:
            info = os.fstat(f.fileno())
            if stat.S_ISREG(info.st_mode) and not info.st_mode & 0o077 and info.st_size == 32:
                return f.read()
    except OSError:
        pass
    raise ValueError("master.key must exist, contain 32 raw bytes and have owner-only permissions")


def seal(key: bytes, value: bytes) -> bytes:
    nonce = os.urandom(12)
    return nonce + AESGCM(key).encrypt(nonce, value, b"notion")


def open_box(key: bytes, blob: bytes) -> bytes:
    return AESGCM(key).decrypt(blob[:12], blob[12:], b"notion")
