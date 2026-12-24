"""PM series (ADR-0028): every work order owns one route module; this file only wires them into the app."""
from fastapi import FastAPI

from cc_engine.api import pm_guidance, pm_inbox, pm_insights, pm_milestones, pm_tasks, pm_views
from cc_engine.config import Settings

MODULES = (pm_tasks, pm_views, pm_inbox, pm_insights, pm_milestones, pm_guidance)


def register(app: FastAPI, cfg: Settings, api: str) -> None:
    for m in MODULES:
        m.register(app, cfg, api)
