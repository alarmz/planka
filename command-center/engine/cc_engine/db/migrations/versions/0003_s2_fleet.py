"""S2 fleet & recovery (ADR-0011): injected clock, per-task deadlines, retry backoff, wait reasons, stop requests,
recovery reports, per-project concurrency, attentions, global fleet_admin role.

engine.now() is the ONLY clock for scheduling decisions (lease/ACK expiry, inactivity, total deadline, backoff, aging,
agent freshness). It adds the test offset only while engine.test_clock.enabled, which the Engine sets from CC_TEST_CLOCK
at start-up (isolated test stacks only).

Revision ID: 0003
Revises: 0002
"""
from alembic import op

revision = "0003"
down_revision = "0002"

SQL = r"""
create table engine.test_clock (
  id int primary key check (id = 1),
  enabled boolean not null default false,
  offset_s bigint not null default 0
);
insert into engine.test_clock (id) values (1);
create function engine.now() returns timestamptz language sql volatile as $$
  select clock_timestamp() + make_interval(secs => coalesce((select case when enabled then offset_s else 0 end
                                                             from engine.test_clock where id = 1), 0))
$$;

alter table engine.tasks
  add column inactivity_s int not null default 600 check (inactivity_s >= 10),
  add column total_s int not null default 5400 check (total_s >= 20),
  add column not_before timestamptz,
  add column wait_reason text;
alter table engine.projects add column max_concurrency int check (max_concurrency is null or max_concurrency >= 1);
alter table engine.attempts
  add column stop_reason text,
  add column tree_clear boolean,
  add column recovery_reported_at timestamptz;
alter table engine.agents drop constraint if exists agents_state_check;
alter table engine.agents add constraint agents_state_check
  check (state in ('online', 'idle', 'offline', 'draining', 'disabled', 'quarantined', 'auth_required'));

create table engine.attentions (
  id uuid primary key default gen_random_uuid(),
  dedup_key text not null unique,
  severity text not null check (severity in ('info', 'warning', 'critical')),
  state text not null default 'open' check (state in ('open', 'acked', 'resolved')),
  project_id uuid references engine.projects(id),
  agent_id uuid references engine.agents(id),
  task_id uuid references engine.tasks(id),
  attempt_id uuid references engine.attempts(id),
  message text not null,
  created_at timestamptz not null default clock_timestamp(),
  acked_by text,
  acked_at timestamptz
);
create table engine.user_roles (
  user_id uuid not null references engine.users(id),
  role text not null check (role in ('fleet_admin')),
  primary key (user_id, role)
);
revoke all on engine.user_roles from cc_engine_ro;
"""


def upgrade() -> None:
    op.execute(SQL)
