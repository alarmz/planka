"""Notion credentials, destination consent, and durable delivery."""

from alembic import op

revision = "0027"
down_revision = "0026"


def upgrade() -> None:
    op.execute("""
create table engine.integration_secrets (
  integration text primary key check(integration='notion'),
  ciphertext bytea not null,
  configured_by uuid not null references engine.users(id),
  configured_at timestamptz not null default clock_timestamp(),
  invalid boolean not null default false
);
revoke all on engine.integration_secrets from cc_engine_ro;
create table engine.notion_settings (
  project_id uuid primary key references engine.projects(id),
  destination uuid not null,
  kind text not null check(kind in ('page','database')),
  enabled boolean not null default false,
  title_column text,
  auto text[] not null default '{}',
  confirmed text[] not null default '{}',
  version int not null default 1,
  since timestamptz not null default clock_timestamp(),
  cursor_seq bigint not null default 0
);
create table engine.notion_previews (
  project_id uuid references engine.notion_settings(project_id),
  doc_kind text,
  doc_id text,
  user_id uuid references engine.users(id),
  digest text not null,
  stamp text not null,
  primary key(project_id,doc_kind,doc_id,user_id)
);
create table engine.notion_archives (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references engine.notion_settings(project_id),
  doc_kind text not null check(doc_kind in ('spec','task','run','adr')),
  doc_id text not null,
  doc_digest text not null,
  stamp text not null,
  destination uuid not null,
  notion_page_id uuid,
  archived_at timestamptz,
  state text not null check(state in ('pending','done','failed')),
  attempts int not null default 0,
  last_error text,
  automatic boolean not null,
  next_at timestamptz not null default now(),
  lease_until timestamptz,
  generation uuid not null default gen_random_uuid(),
  unique(project_id,doc_kind,doc_id)
);
create index notion_due on engine.notion_archives(next_at) where state='pending';
grant select on engine.notion_settings, engine.notion_archives to cc_engine_ro;
revoke all on engine.notion_previews from cc_engine_ro;

-- The importer currently emits no event. Its project link is created in the import transaction.
create function engine.notion_run_event() returns trigger language plpgsql as $$
begin
  insert into engine.outbox(project_id,aggregate_id,aggregate_version,type)
    values(new.project_id,new.run_id,1,'test_run.imported');
  return new;
end $$;
create trigger notion_run_event after insert on engine.test_run_links
  for each row execute function engine.notion_run_event();
    """)


def downgrade() -> None:
    op.execute("""
    drop trigger notion_run_event on engine.test_run_links;
    drop function engine.notion_run_event();
    drop table engine.notion_archives,engine.notion_previews,engine.notion_settings,engine.integration_secrets;
    """)
