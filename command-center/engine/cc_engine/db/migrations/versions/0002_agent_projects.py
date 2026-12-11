"""Agent.allowed_projects (SPEC §4): an agent is dispatched only tasks of projects it is explicitly allowed (deny by default).

Revision ID: 0002
Revises: 0001
"""
from alembic import op

revision = "0002"
down_revision = "0001"


def upgrade() -> None:
    op.execute("""
create table engine.agent_projects (
  agent_id uuid not null references engine.agents(id),
  project_id uuid not null references engine.projects(id),
  primary key (agent_id, project_id)
);
""")
