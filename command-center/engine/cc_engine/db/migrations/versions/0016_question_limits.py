"""Persist specification notes and preserve cancellation events on fallback closure."""
import sqlalchemy as sa
from alembic import op

revision = "0016"
down_revision = "0015"


def upgrade() -> None:
    op.add_column("task_questions", sa.Column("spec_change_note", sa.Text(), sa.CheckConstraint("char_length(spec_change_note) <= 2000")),
                  schema="engine")
    op.execute("""
    update engine.attentions set agent_id = null
      where agent_id is not null and dedup_key in ('question:' || task_id::text, 'question_limit:' || task_id::text);

    create or replace function engine.close_stale_task_question() returns trigger language plpgsql as $$
    begin
      with closed as (
        update engine.task_questions set state = 'canceled', version = version + 1
          where task_id = new.id and state = 'open' returning id
      )
      insert into engine.outbox (project_id, aggregate_id, aggregate_version, type, payload, correlation_id)
        select new.project_id, new.id, new.version, 'task.question_canceled',
          jsonb_build_object('task_id', new.id, 'question_id', closed.id, 'reason',
            case when old.spec_revision_id is distinct from new.spec_revision_id then 'spec_revision_changed'
                 when new.state = 'CANCELED' then 'task_canceled' else 'retry' end),
          gen_random_uuid()::text from closed;
      update engine.attentions
        set state = 'resolved', resolved_at = clock_timestamp(),
            resolved_by = 'engine', resolution = 'task left the question workflow'
        where dedup_key in ('question:' || new.id::text, 'question_limit:' || new.id::text) and state <> 'resolved';
      return new;
    end;
    $$;
    """)


def downgrade() -> None:
    op.execute("""
    create or replace function engine.close_stale_task_question() returns trigger language plpgsql as $$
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
    update engine.attentions a set agent_id = x.agent_id from engine.attempts x
      where a.attempt_id = x.id and a.agent_id is null
        and a.dedup_key in ('question:' || a.task_id::text, 'question_limit:' || a.task_id::text);
    """)
    op.drop_column("task_questions", "spec_change_note", schema="engine")
