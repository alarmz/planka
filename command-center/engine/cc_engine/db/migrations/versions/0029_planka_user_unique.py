"""One Planka user acts for at most one Command Center user (ADR-0023 §2.6, owner decision 2026-12-27). The card-move and
`/cc` paths refuse a Planka user that two accounts claim; with this index that state cannot be written at all.

If two accounts already share a Planka user the upgrade stops and names them: an administrator decides which one keeps it
(`engine-admin unlink-planka-user`); the migration never picks."""
from alembic import op
from sqlalchemy import text

revision = "0029"
down_revision = "0028"


def upgrade() -> None:
    shared = op.get_bind().execute(text(
        "select string_agg(username, ', ' order by username) from engine.users where planka_user_id in "
        "(select planka_user_id from engine.users where planka_user_id is not null group by 1 having count(*) > 1)")).scalar()
    if shared:
        raise RuntimeError(f"these accounts share a Planka user: {shared}. Unlink all but one of each (engine-admin unlink-planka-user), then migrate again.")
    op.execute("create unique index users_planka_user_id_key on engine.users (planka_user_id) where planka_user_id is not null;")


def downgrade() -> None:
    op.execute("drop index engine.users_planka_user_id_key;")
