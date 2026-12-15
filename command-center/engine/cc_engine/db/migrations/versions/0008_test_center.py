"""S5 Test & Evidence Center (ADR-0016): catalog, per-case results, evidence index, rerun jobs, evidence quota.

Revision ID: 0008
Revises: 0007
"""
from alembic import op

revision = "0008"
down_revision = "0007"


def upgrade() -> None:
    op.execute("""
create table engine.test_cases (
  case_id text primary key,
  requirement_id text not null,
  stage text not null,
  title text not null,
  mode text,
  profile text,
  required boolean not null,
  required_evidence text[] not null default '{}',
  revision int not null,
  path text,
  runner text,
  test_nodes text[] not null default '{}',
  status text not null check (status in ('REGISTERED', 'PLANNED', 'RETIRED')),
  catalog_revision int not null,
  registry_revision int not null,
  updated_at timestamptz not null default now()
);
create table engine.catalog_imports (
  id bigserial primary key,
  catalog_revision int not null,
  registry_revision int not null,
  catalog_sha256 text not null,
  registry_sha256 text not null,
  cases int not null,
  imported_at timestamptz not null default now()
);
create table engine.test_results (
  run_id uuid not null references engine.test_runs(run_id),
  case_id text not null,
  status text not null,
  attempt int not null default 0,
  candidate_sha text,
  commit_sha text not null,
  env_digest text,
  finished_at timestamptz,
  primary key (run_id, case_id)
);
create index test_results_case on engine.test_results (case_id, finished_at);
create table engine.evidence (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references engine.test_runs(run_id),
  artifact_id text not null,
  case_id text,
  type text not null,
  relpath text not null,
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint not null check (bytes >= 0),
  sensitivity text,
  retention_until timestamptz,
  legal_hold boolean not null default false,
  state text not null default 'stored' check (state in ('stored', 'expired')),
  finalized_at timestamptz not null default now(),
  expired_at timestamptz,
  unique (run_id, artifact_id)
);
create index evidence_sha on engine.evidence (sha256);
create table engine.rerun_jobs (
  id uuid primary key default gen_random_uuid(),  -- = run_id of the run it will produce (TestRun NOT_RUN until then)
  project_id uuid not null references engine.projects(id),
  case_ids text[] not null,
  commit_sha text not null check (commit_sha ~ '^[0-9a-f]{40}$'),
  env text not null check (env in ('fake', 'sandbox', 'live')),
  requested_by text not null,
  state text not null default 'queued' check (state in ('queued', 'running', 'done', 'failed')),
  result_run_id uuid,
  detail text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table engine.projects add column evidence_quota_bytes bigint not null default 10737418240;
insert into engine.test_results (run_id, case_id, status, attempt, candidate_sha, commit_sha, env_digest, finished_at)
  select r.run_id, x->>'case_id', x->>'status', coalesce((x->>'attempt')::int, 0), r.candidate_sha, r.commit_sha,
         r.manifest->>'env_digest', (r.manifest->>'finished_at')::timestamptz
  from engine.test_runs r, jsonb_array_elements(r.manifest->'results') x
  on conflict do nothing;
""")
