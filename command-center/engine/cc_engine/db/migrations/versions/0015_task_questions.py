"""Task questions, needs-input attempts and attention kinds (ADR-0020).

Revision ID: 0015
Revises: 0014
"""
from alembic import op

revision = "0015"
down_revision = "0014"


def upgrade() -> None:
    op.execute("""
    alter table engine.attempts drop constraint attempts_state_check;
    alter table engine.attempts add constraint attempts_state_check
      check (state in ('queued', 'leased', 'running', 'succeeded', 'failed', 'canceled', 'recovery_pending', 'needs_input'));

    alter table engine.attentions add column kind text not null default 'fault'
      check (kind in ('fault', 'question', 'pin_wait'));

    create table engine.task_questions (
      id uuid primary key default gen_random_uuid(),
      task_id uuid not null references engine.tasks(id),
      attempt_id uuid not null references engine.attempts(id),
      agent_id uuid not null references engine.agents(id),
      spec_revision_id uuid references engine.spec_revisions(id),
      kind text not null check (kind in ('single', 'multi', 'text')),
      prompt text not null check (char_length(prompt) between 1 and 1000),
      options jsonb not null default '[]' check (jsonb_typeof(options) = 'array'),
      min_select int not null,
      max_select int not null,
      requires_owner bool not null default false,
      state text not null default 'open' check (state in ('open', 'answered', 'canceled')),
      spec_change_requested bool not null default false,
      answer jsonb,
      answered_by uuid references engine.users(id),
      answered_at timestamptz,
      asked_at timestamptz not null default engine.now(),
      remind_at timestamptz not null,
      reminded bool not null default false,
      planka_comment_id text,
      version int not null default 1
    );
    create unique index task_questions_one_open on engine.task_questions (task_id) where state = 'open';
    create index task_questions_history on engine.task_questions (task_id, asked_at desc);
    create index task_questions_due on engine.task_questions (remind_at) where state = 'open' and not reminded;

    create function engine.close_stale_task_question() returns trigger language plpgsql as $$
    begin
      update engine.task_questions set state = 'canceled', version = version + 1
        where task_id = new.id and state = 'open';
      update engine.attentions
        set state = 'resolved', resolved_at = clock_timestamp(),
            resolved_by = 'engine', resolution = 'task left the question workflow'
        where dedup_key in ('question:' || new.id::text, 'question_limit:' || new.id::text) and state <> 'resolved';
      return new;
    end;
    $$;
    create trigger close_stale_task_question after update of state, spec_revision_id on engine.tasks
      for each row when ((old.state = 'NEEDS_ATTENTION' and new.state <> 'NEEDS_ATTENTION')
        or old.spec_revision_id is distinct from new.spec_revision_id)
      execute function engine.close_stale_task_question();
    """)


def downgrade() -> None:
    op.execute("""
    drop trigger close_stale_task_question on engine.tasks;
    drop function engine.close_stale_task_question();
    drop table engine.task_questions;
    alter table engine.attentions drop column kind;

    update engine.attempts set state = 'failed', failure_class = 'evidence_missing' where state = 'needs_input';
    alter table engine.attempts drop constraint attempts_state_check;
    alter table engine.attempts add constraint attempts_state_check
      check (state in ('queued', 'leased', 'running', 'succeeded', 'failed', 'canceled', 'recovery_pending'));
    """)
