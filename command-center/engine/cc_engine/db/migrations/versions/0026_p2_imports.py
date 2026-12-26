"""F5 import wizard (ADR-0024 §2.1): one row per import; the state of each step is read from what exists, `steps` keeps only
what people decided (grants, agents, first spec) and `assessment` the last step-2 result. Nothing secret is stored here."""
from alembic import op

revision = "0026"
down_revision = "0025"


def upgrade() -> None:
    op.execute("""
    create table engine.project_imports (
      id uuid primary key default gen_random_uuid(),
      created_by uuid not null references engine.users(id),
      repo_target_id uuid not null references engine.repo_targets(id),
      project_id uuid references engine.projects(id),
      assessment jsonb,
      steps jsonb not null default '{}'::jsonb check (jsonb_typeof(steps) = 'object'),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create index project_imports_created_by on engine.project_imports (created_by, created_at desc);
    """)


def downgrade() -> None:
    op.execute("""
    drop table engine.project_imports;
    """)
