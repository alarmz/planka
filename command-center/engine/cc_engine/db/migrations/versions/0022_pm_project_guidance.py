"""PM-9 agent guidance (ADR-0028 §10): the owner's text per project, every revision kept; an attempt records the revision it was given."""
from alembic import op

revision = "0022"
down_revision = "0021"


def upgrade() -> None:
    op.execute("""
    create table engine.project_guidance (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references engine.projects(id),
      revision int not null check (revision >= 1),
      content text not null check (char_length(content) <= 4000),
      created_by uuid not null references engine.users(id),
      created_at timestamptz not null default now(),
      unique (project_id, revision)
    );
    alter table engine.attempts add column guidance_revision int;
    """)


def downgrade() -> None:
    op.execute("""
    alter table engine.attempts drop column guidance_revision;
    drop table engine.project_guidance;
    """)
