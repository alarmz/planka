"""The cleaned end of a failed candidate pipeline's job log, for the next dev attempt (ADR-0027 §7)."""
from alembic import op

revision = "0018"
down_revision = "0017"


def upgrade() -> None:
    op.execute("""alter table engine.ci_pipelines add column failure_job text, add column failure_log text,
                  add column failure_log_tries integer not null default 0;""")


def downgrade() -> None:
    op.execute("alter table engine.ci_pipelines drop column failure_job, drop column failure_log, drop column failure_log_tries;")
