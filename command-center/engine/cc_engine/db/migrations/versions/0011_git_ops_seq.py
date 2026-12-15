"""ADR-0018 §4: git_ops run in insertion order per task. created_at is now() (constant within a transaction), so the three
operations a dev result enqueues together tied and an MR could be requested before its source branch was pushed.

Revision ID: 0011
Revises: 0010
"""
from alembic import op

revision = "0011"
down_revision = "0010"


def upgrade() -> None:
    op.execute("alter table engine.git_ops add column seq bigserial;")
