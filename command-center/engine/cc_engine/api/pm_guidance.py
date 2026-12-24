"""Routes of PM-9 (/projects/{id}/guidance). Owned by the PM-9 work order (docs/dev/PM-CONTRACT.md §2)."""
from fastapi import FastAPI

from cc_engine.config import Settings


def register(app: FastAPI, cfg: Settings, api: str) -> None:
    """Add this work order's routes. Shared helpers come from the app module, imported here (not at module top,
    which would be a circular import): `from cc_engine.api import app as base` -> base._user, base._grant, base._uuid ..."""
