"""F4 AD login (ADR-0023 §2.3): when an AD user's account was last confirmed against the directory. The other AD columns of
engine.users (auth_source, display_name, email, external_id, last_login_at) come from 0024. engine.users is not readable by
cc_engine_ro at all (0001), so the new column needs no grant or revoke."""
from alembic import op

revision = "0028"
down_revision = "0027"


def upgrade() -> None:
    op.execute("alter table engine.users add column ad_checked_at timestamptz;")


def downgrade() -> None:
    op.execute("alter table engine.users drop column ad_checked_at;")
