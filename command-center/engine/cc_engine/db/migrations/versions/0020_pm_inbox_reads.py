"""PM-5 inbox (ADR-0028 §6): per-user read marks of computed inbox items. (engine.inbox is the webhook inbox: another thing.)"""
from alembic import op

revision = "0020"
down_revision = "0019"


def upgrade() -> None:
    op.execute("""
    create table engine.inbox_reads (
      user_id uuid not null references engine.users(id),
      item_key text not null check (char_length(item_key) between 3 and 120),
      read_at timestamptz not null default now(),
      primary key (user_id, item_key)
    );
    revoke all on engine.inbox_reads from cc_engine_ro;
    """)


def downgrade() -> None:
    op.execute("""
    drop table engine.inbox_reads;
    """)
