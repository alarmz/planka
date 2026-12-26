"""PM-R2 m2 / PM-R4 m1: the inbox, project health and insights all look up a task's state transitions; without an index every
overview poll scans the whole outbox."""
from alembic import op

revision = "0023"
down_revision = "0022"


def upgrade() -> None:
    op.execute("""create index outbox_task_transitions on engine.outbox (aggregate_id, created_at)
                  where type in ('task.transitioned', 'task.created');""")


def downgrade() -> None:
    op.execute("drop index engine.outbox_task_transitions;")
