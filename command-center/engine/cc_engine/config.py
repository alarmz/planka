"""Engine settings from the process environment (compose env / host admin). Values are never logged."""
from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Settings:
    db_dsn: str
    planka_url: str
    planka_api_key: str
    webhook_token: str
    session_ttl_s: int = 12 * 3600
    lease_s: int = 60
    ack_timeout_s: int = 30
    agent_fresh_s: int = 30          # an agent is schedulable only while its runner has been seen this recently
    reconcile_every_s: float = 5.0
    reconcile_grace_s: float = 15.0  # leave a just-moved card to its webhook before re-projecting it
    live_window_s: float = 30.0      # sync status is live only if a reconcile succeeded this recently
    background: bool = True
    test_clock: bool = False         # ADR-0011 §2: CC_TEST_CLOCK=1 only in isolated test stacks
    public_url: str | None = None    # SPEC §3.2: browser-facing Command Center URL, linked from Planka cards


def from_env() -> Settings:
    e = os.environ
    return Settings(
        db_dsn=e["CC_ENGINE_DB_DSN"],
        planka_url=e.get("CC_PLANKA_INTERNAL_URL", e.get("CC_PLANKA_URL", "")),
        planka_api_key=e.get("CC_PLANKA_SERVICE_API_KEY", ""),
        webhook_token=e.get("CC_WEBHOOK_TOKEN", ""),
        background=e.get("CC_ENGINE_BACKGROUND", "1") == "1",
        test_clock=e.get("CC_TEST_CLOCK", "0") == "1",
        public_url=e.get("CC_PUBLIC_URL") or None,
    )
