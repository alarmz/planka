"""PM-4 saved views (ADR-0028 §5): a named task-page query, private or shared with one project."""
from alembic import op

revision = "0019"
down_revision = "0018"


def upgrade() -> None:
    op.execute("""
    create table engine.saved_views (
      id uuid primary key default gen_random_uuid(),
      owner_user_id uuid not null references engine.users(id),
      project_id uuid references engine.projects(id),
      name text not null check (char_length(name) between 1 and 60),
      query text not null check (char_length(query) <= 2000),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create index saved_views_owner on engine.saved_views (owner_user_id) where project_id is null;
    create index saved_views_project on engine.saved_views (project_id) where project_id is not null;
    revoke all on engine.saved_views from cc_engine_ro;
    """)


def downgrade() -> None:
    op.execute("""
    drop table engine.saved_views;
    """)
