"""Apply Alembic migrations (SPEC §2: Engine DB has its own database/role and Alembic revisions owned by W1)."""
from __future__ import annotations

import sys
from pathlib import Path

from alembic import command
from alembic.config import Config


def sa_url(dsn: str) -> str:
    return dsn.replace("postgresql://", "postgresql+psycopg://", 1) if dsn.startswith("postgresql://") else dsn


def upgrade(dsn: str, revision: str = "head") -> None:
    cfg = Config()
    cfg.set_main_option("script_location", str(Path(__file__).parent / "migrations"))
    cfg.attributes["url"] = sa_url(dsn)  # via attributes, not the ini parser (passwords may contain '%')
    command.upgrade(cfg, revision)


if __name__ == "__main__":
    import os

    upgrade(os.environ["CC_ENGINE_DB_DSN"], *(sys.argv[1:2] or ["head"]))
