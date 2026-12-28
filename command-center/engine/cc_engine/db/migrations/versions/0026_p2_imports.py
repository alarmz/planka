"""F5 import wizard (ADR-0024 §2.1): one row per import; the state of each step is read from what exists, `steps` keeps only
what people decided (grants, agents, first spec) and `assessment` the last step-2 result. Nothing secret is stored here, and
no text read from the repository: a test command is stored as a fixed tool name (RE5-1). The read-only role still sees no
assessment and no steps: only the columns that say which import is which (deploy/s1 grants it every new table by default)."""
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
    create index project_imports_page on engine.project_imports (created_at desc, id desc);
    revoke all on engine.project_imports from cc_engine_ro;
    grant select (id, created_by, repo_target_id, project_id, created_at, updated_at) on engine.project_imports to cc_engine_ro;
    """)


def downgrade() -> None:
    op.execute("""
    drop table engine.project_imports;
    """)
