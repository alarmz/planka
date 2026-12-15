"""S3 conformance (ADR-0013): DONE only after a real merge through the local Git broker; cancel in every stage.

- tasks: the candidate this task would merge (exact SHA, the target it was built on, its tree, the reviewed head).
- approvals: a merge approval can be canceled (task canceled before the merge) or superseded (target moved: new candidate).
- projects.repo_binding: only the local broker exists in S3 ('local'); NULL = no repository (never reaches DONE).

Revision ID: 0005
Revises: 0004
"""
from alembic import op

revision = "0005"
down_revision = "0004"

SQL = r"""
alter table engine.tasks
  add column candidate_sha text check (candidate_sha ~ '^[0-9a-f]{40}$'),
  add column target_sha text check (target_sha ~ '^[0-9a-f]{40}$'),
  add column candidate_tree text check (candidate_tree ~ '^[0-9a-f]{40}$'),
  add column candidate_head_sha text check (candidate_head_sha ~ '^[0-9a-f]{40}$');
alter table engine.approvals drop constraint approvals_decision_check;
alter table engine.approvals add constraint approvals_decision_check
  check (decision in ('pending', 'approve', 'reject', 'canceled', 'superseded'));
alter table engine.projects add constraint projects_repo_binding_check check (repo_binding is null or repo_binding = 'local');
"""


def upgrade() -> None:
    op.execute(SQL)
