"""Phase 2 (ADR-0022..0026): every work package owns one route module; this file only wires them into the app."""
from fastapi import FastAPI

from cc_engine.api import p2_auth, p2_imports, p2_notion, p2_proposals, p2_users
from cc_engine.config import Settings

MODULES = (p2_users, p2_auth, p2_proposals, p2_imports, p2_notion)


def register(app: FastAPI, cfg: Settings, api: str) -> None:
    for m in MODULES:
        m.register(app, cfg, api)
