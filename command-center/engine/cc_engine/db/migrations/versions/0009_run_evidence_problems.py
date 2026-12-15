"""ADR-0016 §9: what made an admitted run EVIDENCE_INCOMPLETE (missing/altered artifacts, verifier findings).

Revision ID: 0009
Revises: 0008
"""
from alembic import op

revision = "0009"
down_revision = "0008"


def upgrade() -> None:
    op.execute("alter table engine.test_runs add column evidence_problems jsonb;")
