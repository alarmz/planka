"""PM-7 milestones and the owner's status note (ADR-0028 §8). A milestone is a planning label: not part of any approval digest."""
from alembic import op

revision = "0021"
down_revision = "0020"


def upgrade() -> None:
    op.execute("""
    create table engine.milestones (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references engine.projects(id),
      name text not null check (char_length(name) between 1 and 80),
      target_date date,
      created_at timestamptz not null default now(),
      unique (project_id, name)
    );
    alter table engine.tasks add column milestone_id uuid references engine.milestones(id) on delete set null;
    create index tasks_milestone on engine.tasks (milestone_id) where milestone_id is not null;
    alter table engine.projects add column status_note text check (char_length(status_note) <= 500),
      add column status_note_by uuid references engine.users(id), add column status_note_at timestamptz;
    """)


def downgrade() -> None:
    op.execute("""
    alter table engine.projects drop column status_note, drop column status_note_by, drop column status_note_at;
    alter table engine.tasks drop column milestone_id;
    drop table engine.milestones;
    """)
