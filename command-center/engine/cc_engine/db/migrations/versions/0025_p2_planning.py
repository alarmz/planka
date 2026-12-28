"""ADR-0022. A planning attempt precedes any task, sometimes even its project."""
from alembic import op

revision = "0025"
down_revision = "0024"


def upgrade() -> None:
    op.execute("""
    create table engine.board_creation (
      creation_key text primary key,
      marker uuid not null default gen_random_uuid(),
      planka_project_id text,
      board_id text
);
    revoke all on engine.board_creation from cc_engine_ro;
    alter table engine.projects add column creation_key text unique;
    alter table engine.spec_revisions
      add column author_kind text not null default 'user' check (author_kind in ('user','agent')),
      add column author_agent_id uuid references engine.agents(id),
      add constraint revision_author check ((author_kind='agent') = (author_agent_id is not null));
    create table engine.project_proposals (
      id uuid primary key default gen_random_uuid(),
      status text not null default 'planning' check (status in ('pending','planning','awaiting_owner','needs_input','created','drafted','failed','rejected')),
      proposer_id uuid references engine.users(id),
      owner_id uuid not null references engine.users(id),
      origin_agent_id uuid references engine.agents(id),
      author_agent_id uuid references engine.agents(id),
      project_id uuid references engine.projects(id),
      spec_id uuid references engine.specs(id),
      revision_id uuid references engine.spec_revisions(id),
      repo_target_id uuid references engine.repo_targets(id),
      attachment_ids uuid[] not null default '{}',
      idea text not null,
      document jsonb,
      feedback text,
      question jsonb,
      answers jsonb not null default '[]',
      failures int not null default 0,
      reason text,
      version int not null default 1,
      created_at timestamptz not null default clock_timestamp()
);
    revoke all on engine.project_proposals from cc_engine_ro;
    grant select (id,status,project_id,spec_id,revision_id,version,created_at) on engine.project_proposals to cc_engine_ro;
    alter table engine.attempts add column proposal_id uuid references engine.project_proposals(id);
    alter table engine.attempts
      alter column task_id drop not null,
      drop constraint attempts_stage_kind_check,
      add constraint attempts_stage_kind_check check (stage_kind in ('dev','review','validation','spec_discussion','plan')),
      add constraint attempt_subject check ((stage_kind='plan') = (proposal_id is not null) and (task_id is null) = (stage_kind='plan'));
    create unique index attempts_one_active_plan on engine.attempts(proposal_id)
      where stage_kind='plan' and state in ('queued','leased','running','recovery_pending');
    """)


def downgrade() -> None:
    op.execute("""
    delete from engine.attentions where attempt_id in (select id from engine.attempts where stage_kind='plan');
    delete from engine.attempt_events where attempt_id in (select id from engine.attempts where stage_kind='plan');
    delete from engine.leases where attempt_id in (select id from engine.attempts where stage_kind='plan');
    delete from engine.attempts where stage_kind='plan';
    alter table engine.attempts drop constraint attempts_stage_kind_check, drop column proposal_id,
      alter column task_id set not null,
      add constraint attempts_stage_kind_check check (stage_kind in ('dev','review','validation','spec_discussion'));
    drop table engine.project_proposals;
    drop table engine.board_creation;
    alter table engine.spec_revisions drop column author_agent_id, drop column author_kind;
    alter table engine.projects drop column creation_key;
    """)
