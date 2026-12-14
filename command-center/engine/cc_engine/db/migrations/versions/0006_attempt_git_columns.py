"""ADR-0013 §1: the git columns SPEC §4 lists for an Attempt (base_sha, head_sha, candidate_sha).

0005 assumed S1 had created them; it had not (official GREEN e2e fd3af505 on de62c4f3: every claim in a repo-bound
project failed with UndefinedColumn attempts.base_sha). A new revision, because 0005 is already applied on ccs1.

Revision ID: 0006
Revises: 0005
"""
from alembic import op

revision = "0006"
down_revision = "0005"

SQL = r"""
alter table engine.attempts
  add column base_sha text check (base_sha ~ '^[0-9a-f]{40}$'),
  add column head_sha text check (head_sha ~ '^[0-9a-f]{40}$'),
  add column candidate_sha text check (candidate_sha ~ '^[0-9a-f]{40}$');
"""


def upgrade() -> None:
    op.execute(SQL)
