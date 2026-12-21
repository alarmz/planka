"""Persist the start of the current pinned-agent outage (ADR-0021)."""
from alembic import op

revision = "0017"
down_revision = "0016"


def upgrade() -> None:
    op.execute("alter table engine.tasks add column pin_wait_since timestamptz;")


def downgrade() -> None:
    op.execute("alter table engine.tasks drop column pin_wait_since;")
