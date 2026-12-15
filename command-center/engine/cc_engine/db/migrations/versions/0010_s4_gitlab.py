"""S4 sandbox GitLab (ADR-0018 §4): GitLab-bound projects, a Git side-effect outbox, CI pipeline state per candidate.

- projects.repo_binding: 'gitlab' joins 'local' (NULL = no repository).
- git_ops: every write to GitLab (push agent branch, push candidate, ensure MR, notes, merge, revert) is an outbox row with a unique
  operation key. A worker executes it; a lost response is reconciled with the same key, never repeated blindly (SPEC §5.1).
- ci_pipelines: the latest known pipeline per (task, candidate). Webhook and poll both write it; status never regresses from
  a final state and an older pipeline never overwrites a newer one (G4-009).
- tasks.mr_iid / candidate_ref / candidate_seq: the MR and the candidate branch the broker pushed.

Revision ID: 0010
Revises: 0009
"""
from alembic import op

revision = "0010"
down_revision = "0009"

SQL = r"""
alter table engine.projects drop constraint projects_repo_binding_check;
alter table engine.projects add constraint projects_repo_binding_check
  check (repo_binding is null or repo_binding in ('local', 'gitlab'));

alter table engine.tasks
  add column mr_iid integer,
  add column candidate_ref text check (candidate_ref ~ '^cc/candidate/[A-Za-z0-9][A-Za-z0-9_-]{0,63}/[0-9]{1,6}$'),
  add column candidate_seq integer not null default 0;

create table engine.git_ops (
  id uuid primary key default gen_random_uuid(),
  op_key text not null unique,
  project_id uuid not null references engine.projects(id),
  task_id uuid references engine.tasks(id),
  kind text not null check (kind in ('push_agent', 'push_candidate', 'ensure_mr', 'note', 'merge', 'revert')),
  payload jsonb not null,
  state text not null default 'pending' check (state in ('pending', 'done', 'failed')),
  tries integer not null default 0,
  result jsonb,
  last_error text,
  next_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index git_ops_pending on engine.git_ops (next_at) where state = 'pending';

create table engine.ci_pipelines (
  task_id uuid not null references engine.tasks(id),
  candidate_sha text not null check (candidate_sha ~ '^[0-9a-f]{40}$'),
  ref text not null,
  pipeline_id bigint not null,
  status text not null,
  source text not null check (source in ('webhook', 'poll')),
  web_url text,
  updated_at timestamptz not null default now(),
  primary key (task_id, candidate_sha)
);

create table engine.gitlab_events (
  event_uuid text primary key,
  kind text not null,
  received_at timestamptz not null default now()
);
"""


def upgrade() -> None:
    op.execute(SQL)
