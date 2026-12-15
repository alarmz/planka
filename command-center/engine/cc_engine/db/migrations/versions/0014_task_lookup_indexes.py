"""Per-project and parent lookups on engine.tasks. The Global View snapshot counts tasks per project (4 subqueries x 500
projects) and checks for child tasks; without these indexes each one scanned the whole table (~2 s at ~7100 tasks, so
SSE-driven refreshes missed the live window, P3-007 run 15d436be).

Revision ID: 0014
Revises: 0013
"""
from alembic import op

revision = "0014"
down_revision = "0013"


def upgrade() -> None:
    op.execute("create index if not exists tasks_project_state_idx on engine.tasks (project_id, state);")
    op.execute("create index if not exists tasks_parent_idx on engine.tasks (parent_task_id) where parent_task_id is not null;")


def downgrade() -> None:
    op.execute("drop index if exists engine.tasks_parent_idx;")
    op.execute("drop index if exists engine.tasks_project_state_idx;")
