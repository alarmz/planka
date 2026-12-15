"""SPEC §3.1/§4: an approval keeps the approver's role next to the approver (internal S3 review S2).

Revision ID: 0007
Revises: 0006
"""
from alembic import op

revision = "0007"
down_revision = "0006"


def upgrade() -> None:
    op.execute("alter table engine.approvals add column approver_role text check (approver_role in ('owner', 'operator', 'fleet_admin'));")
