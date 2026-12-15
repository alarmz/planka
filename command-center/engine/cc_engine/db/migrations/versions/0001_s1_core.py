"""S1 core schema: projects/bindings, users/sessions/grants, tasks/approvals, agents/attempts/leases/events,
outbox/inbox, command results, sync state, test runs (SPEC §4, §5, ADR-0010 §5).

Invariants enforced by the database, not by application code alone (SPEC §5):
- one active attempt per task          -> attempts_one_active_per_task (partial unique)
- one active lease per agent           -> leases_one_active_per_agent (partial unique)
- epochs strictly increase             -> global sequence lease_epoch_seq + unique(agent_id, epoch)
- one result per idempotency key       -> command_results primary key
- one inbox row per delivery dedup key -> inbox primary key

Revision ID: 0001
Revises:
"""
from alembic import op

revision = "0001"
down_revision = None

SQL = r"""
create table engine.users (
  id uuid primary key default gen_random_uuid(),
  username text not null unique,
  password_hash text not null,
  planka_user_id text,
  disabled boolean not null default false,
  created_at timestamptz not null default now()
);
create table engine.sessions (
  token_hash text primary key,
  user_id uuid not null references engine.users(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create table engine.projects (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  planka_project_id text,
  policy_version text not null default 's1-default',
  created_at timestamptz not null default now()
);
create table engine.board_bindings (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null unique references engine.projects(id),
  board_id text not null unique,
  list_mapping jsonb not null,
  projection_version bigint not null default 1,
  created_at timestamptz not null default now()
);
create table engine.project_grants (
  user_id uuid not null references engine.users(id),
  project_id uuid not null references engine.projects(id),
  role text not null check (role in ('operator', 'viewer')),
  primary key (user_id, project_id)
);
create table engine.tasks (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references engine.projects(id),
  planka_card_id text unique,
  title text not null,
  state text not null default 'DRAFT',
  priority int not null default 2,
  version bigint not null default 1 check (version >= 1),
  capability text not null,
  pinned_agent uuid,
  retry_budget int not null default 3,
  acceptance_policy text not null,
  requirement_ids text[] not null default '{}',
  approval_id uuid,
  release_policy text not null default 'manual' check (release_policy in ('manual', 'auto')),
  created_by uuid references engine.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  ready_at timestamptz
);
create index tasks_ready_idx on engine.tasks (priority, ready_at, created_at, id) where state = 'READY';
create table engine.approvals (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references engine.projects(id),
  task_id uuid references engine.tasks(id),
  subject text not null,
  digest text not null,
  policy_version text not null,
  approver text,
  decision text not null default 'pending' check (decision in ('pending', 'approve', 'reject')),
  version bigint not null default 1,
  reason text,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  superseded_at timestamptz
);
create table engine.agents (
  id uuid primary key default gen_random_uuid(),
  unix_user text not null,
  provider text not null check (provider in ('claude', 'codex')),
  capabilities text[] not null,
  token_hash text not null unique,
  state text not null default 'idle',
  heartbeat_at timestamptz,
  created_at timestamptz not null default now()
);
create sequence engine.lease_epoch_seq;
create table engine.attempts (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references engine.tasks(id),
  stage_kind text not null check (stage_kind in ('dev', 'review', 'validation', 'spec_discussion')),
  seq int not null,
  agent_id uuid references engine.agents(id),
  lease_epoch bigint,
  state text not null check (state in ('queued', 'leased', 'running', 'succeeded', 'failed', 'canceled', 'recovery_pending')),
  exit_code int,
  failure_class text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  progress_at timestamptz,
  finished_at timestamptz,
  unique (task_id, stage_kind, seq)
);
create unique index attempts_one_active_per_task on engine.attempts (task_id) where state in ('queued', 'leased', 'running');
create table engine.leases (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references engine.agents(id),
  attempt_id uuid not null unique references engine.attempts(id),
  epoch bigint not null,
  fencing_token_hash text not null,
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  released_at timestamptz,
  unique (agent_id, epoch)
);
create unique index leases_one_active_per_agent on engine.leases (agent_id) where released_at is null;
create table engine.attempt_events (
  attempt_id uuid not null references engine.attempts(id),
  seq int not null,
  epoch bigint not null,
  kind text not null,
  at timestamptz not null,
  raw_ref text,
  failure_class text,
  data jsonb not null default '{}',
  received_at timestamptz not null default now(),
  primary key (attempt_id, seq)
);
create table engine.outbox (
  event_id uuid primary key default gen_random_uuid(),
  project_id uuid,
  aggregate_id uuid not null,
  aggregate_version bigint not null,
  type text not null,
  schema_version int not null default 1,
  payload jsonb not null default '{}',
  correlation_id text,
  created_at timestamptz not null default clock_timestamp(),
  published_at timestamptz
);
create index outbox_unpublished on engine.outbox (created_at) where published_at is null;
create table engine.inbox (
  source text not null,
  dedup_key text not null,
  event text,
  payload jsonb not null,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  outcome text,
  primary key (source, dedup_key)
);
create index inbox_pending on engine.inbox (received_at) where processed_at is null;
create table engine.command_results (
  task_id uuid not null references engine.tasks(id),
  idempotency_key text not null,
  request_digest text not null,
  command text not null,
  actor text not null,
  status_code int not null,
  response_json jsonb not null,
  created_at timestamptz not null default now(),
  primary key (task_id, idempotency_key)
);
create table engine.idempotency (
  scope text not null,
  idempotency_key text not null,
  request_digest text not null,
  status_code int not null,
  response_json jsonb not null,
  created_at timestamptz not null default now(),
  primary key (scope, idempotency_key)
);
create table engine.sync_state (
  id int primary key check (id = 1),
  last_reconciled_at timestamptz,
  last_error text,
  updated_at timestamptz not null default now()
);
insert into engine.sync_state (id) values (1);
create table engine.test_runs (
  run_id uuid primary key,
  stage text not null,
  commit_sha text not null,
  candidate_sha text,
  status text not null,
  case_ids text[] not null,
  manifest_sha256 text not null,
  manifest jsonb not null,
  imported_at timestamptz not null default now()
);
create table engine.test_run_links (
  run_id uuid not null references engine.test_runs(run_id),
  project_id uuid not null references engine.projects(id),
  task_id uuid references engine.tasks(id),
  created_at timestamptz not null default now(),
  unique (run_id, project_id, task_id)
);
create table engine.audit (
  id bigserial primary key,
  at timestamptz not null default now(),
  actor text not null,
  action text not null,
  object text not null,
  result text not null,
  correlation_id text
);
-- the read-only test role sees invariants, never credential material (hashes included)
revoke all on engine.users, engine.sessions from cc_engine_ro;
revoke select on engine.agents from cc_engine_ro;
grant select (id, unix_user, provider, capabilities, state, heartbeat_at, created_at) on engine.agents to cc_engine_ro;
"""


def upgrade() -> None:
    op.execute(SQL)
