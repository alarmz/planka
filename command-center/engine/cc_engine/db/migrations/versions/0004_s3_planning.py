"""S3 planning & overview (ADR-0012): owner role, specs/revisions/messages, attachments, dependencies, materializations,
stage verdicts, merge approvals, event stream sequence + horizon, attention occurrences/resolve, managed-card state.

Revision ID: 0004
Revises: 0003
"""
from alembic import op

revision = "0004"
down_revision = "0003"

SQL = r"""
alter table engine.project_grants drop constraint project_grants_role_check;
alter table engine.project_grants add constraint project_grants_role_check check (role in ('owner', 'operator', 'viewer'));

create table engine.specs (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references engine.projects(id),
  title text not null check (length(title) between 1 and 200),
  created_by uuid references engine.users(id),
  created_at timestamptz not null default now(),
  fixture_turn int not null default 0
);
create index specs_project on engine.specs (project_id, created_at);

create table engine.attachments (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references engine.projects(id),
  filename text not null,
  content_type text not null,
  bytes bigint not null check (bytes >= 0),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  storage_key text not null,
  sensitivity text not null default 'normal' check (sensitivity in ('normal', 'secret')),
  created_by uuid references engine.users(id),
  created_at timestamptz not null default clock_timestamp()
);
create index attachments_project on engine.attachments (project_id, created_at);

create table engine.spec_revisions (
  id uuid primary key default gen_random_uuid(),
  spec_id uuid not null references engine.specs(id),
  project_id uuid not null references engine.projects(id),
  revision int not null check (revision >= 1),
  content_markdown text not null,
  attachment_ids uuid[] not null default '{}',
  proposal jsonb not null default '{"tasks": []}',
  proposal_digest text not null,
  content_digest text not null,
  status text not null default 'draft' check (status in ('draft', 'approved', 'superseded')),
  approval_id uuid references engine.approvals(id),
  version bigint not null default 1,
  created_by uuid references engine.users(id),
  created_at timestamptz not null default clock_timestamp(),
  unique (spec_id, revision)
);
-- an approved revision is immutable: only its status may move approved -> superseded
create function engine.spec_revision_immutable() returns trigger language plpgsql as $$
begin
  if old.status <> 'draft' and (new.content_markdown, new.attachment_ids, new.proposal, new.content_digest)
       is distinct from (old.content_markdown, old.attachment_ids, old.proposal, old.content_digest) then
    raise exception 'approved spec revision % is immutable', old.id;
  end if;
  return new;
end $$;
create trigger spec_revision_immutable before update on engine.spec_revisions
  for each row execute function engine.spec_revision_immutable();

create table engine.spec_messages (
  id uuid primary key default gen_random_uuid(),
  spec_id uuid not null references engine.specs(id),
  seq int not null,
  author_kind text not null check (author_kind in ('user', 'agent')),
  author text not null,
  body_markdown text not null,
  attachment_ids uuid[] not null default '{}',
  proposal jsonb,
  created_at timestamptz not null default clock_timestamp(),
  unique (spec_id, seq)
);

alter table engine.tasks
  add column spec_revision_id uuid references engine.spec_revisions(id),
  add column proposal_key text,
  add column parent_task_id uuid references engine.tasks(id),
  add column ready_requested boolean not null default false,
  add column block_reasons text[] not null default '{}',
  add column card_state text not null default 'ok' check (card_state in ('ok', 'deleted')),
  add column merge_approval_id uuid references engine.approvals(id),
  add column merge_result jsonb;
-- S4 binds a repository through the Git broker; until then every project is "no-repo" (ADR-0012 §5)
alter table engine.projects add column repo_binding text;

create table engine.dependencies (
  project_id uuid not null references engine.projects(id),
  task_id uuid not null references engine.tasks(id),
  prerequisite_id uuid not null references engine.tasks(id),
  created_at timestamptz not null default clock_timestamp(),
  primary key (task_id, prerequisite_id),
  check (task_id <> prerequisite_id)
);
create index dependencies_prereq on engine.dependencies (prerequisite_id);

create table engine.materializations (
  revision_id uuid primary key references engine.spec_revisions(id),
  task_ids uuid[] not null,
  created_by text not null,
  created_at timestamptz not null default clock_timestamp()
);

alter table engine.attempts
  add column verdict text check (verdict in ('accept', 'changes_requested', 'pass', 'fail')),
  add column findings jsonb;

-- SSE stream (ADR-0012 §7): one sequencer stamps committed outbox rows in visibility order
create sequence engine.stream_seq;
alter table engine.outbox add column stream_seq bigint unique;
create index outbox_unsequenced on engine.outbox (created_at) where stream_seq is null;
create table engine.event_horizon (
  id int primary key check (id = 1),
  min_seq bigint not null default 0
);
insert into engine.event_horizon (id) values (1);

alter table engine.attentions
  add column occurrences int not null default 1,
  add column last_seen_at timestamptz not null default clock_timestamp(),
  add column reopened_count int not null default 0,
  add column resolved_by text,
  add column resolved_at timestamptz,
  add column resolution text;
"""


def upgrade() -> None:
    op.execute(SQL)
