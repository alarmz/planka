"""ADR-0026 account administration and automatic project membership."""
from alembic import op

revision = "0024_p2_users"
down_revision = "0023_pm_transition_index"


def upgrade() -> None:
    op.execute("""
    alter table engine.users
      add column auth_source text not null default 'local' check (auth_source in ('local','ad')),
      add column display_name text,
      add column email text,
      add column external_id text unique,
      add column last_login_at timestamptz,
      add column must_change_password boolean not null default false,
      add column version integer not null default 1,
      alter column password_hash drop not null;
    alter table engine.user_roles drop constraint user_roles_role_check;
    alter table engine.user_roles add constraint user_roles_role_check
      check (role in ('fleet_admin','repo_admin','user_admin','project_creator'));
    create table engine.default_grants (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null unique references engine.users(id),
      role text not null check (role in ('viewer','operator','owner')),
      created_by uuid not null references engine.users(id),
      created_at timestamptz not null default now()
    );
    revoke all on engine.users, engine.user_roles, engine.default_grants from cc_engine_ro;
    grant select (id, username, disabled, created_at, auth_source, display_name, last_login_at,
                  must_change_password, version) on engine.users to cc_engine_ro;
    grant select on engine.default_grants to cc_engine_ro;
    """)


def downgrade() -> None:
    op.execute("""
    revoke select (id, username, disabled, created_at, auth_source, display_name, last_login_at,
                   must_change_password, version) on engine.users from cc_engine_ro;
    drop table engine.default_grants;
    delete from engine.user_roles where role in ('user_admin','project_creator');
    alter table engine.user_roles drop constraint user_roles_role_check;
    alter table engine.user_roles add constraint user_roles_role_check check (role in ('fleet_admin','repo_admin'));
    update engine.users set disabled=true, password_hash='!' where auth_source='ad' or password_hash is null or must_change_password;
    alter table engine.users alter column password_hash set not null, drop column auth_source,
      drop column display_name, drop column email, drop column external_id, drop column last_login_at,
      drop column must_change_password, drop column version;
    """)
