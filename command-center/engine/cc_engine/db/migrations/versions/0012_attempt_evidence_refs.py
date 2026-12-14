"""ADR-0018 §5 (SPEC §6.2 review schema): the evidence references a review/validation verdict cites.

Revision ID: 0012
Revises: 0011
"""
from alembic import op

revision = "0012"
down_revision = "0011"


def upgrade() -> None:
    op.execute("alter table engine.attempts add column evidence_refs jsonb;")
