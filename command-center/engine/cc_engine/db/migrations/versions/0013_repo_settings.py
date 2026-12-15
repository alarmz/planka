"""Repo settings (ADR-0019): GitLab connections and targets managed in the UI; several GitLab projects per Engine.

- repo_connections: one GitLab site. secret_ref names a server directory holding token / ca.crt / webhook; no secret is stored here.
- repo_targets: one GitLab project of a connection. mirror_key is fixed at creation (the broker's local mirror directory).
- projects.repo_target_id: the target a 'gitlab' project is bound to (never set for 'local' / unbound projects).
- user_roles.role: 'repo_admin' (SPEC §3 Admin: system configuration, no project authority) joins 'fleet_admin'.

Revision ID: 0013
Revises: 0012
"""
from alembic import op

revision = "0013"
down_revision = "0012"

SQL = r"""
create table engine.repo_connections (
  id uuid primary key default gen_random_uuid(),
  name text not null unique check (name ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  base_url text not null check (base_url ~ '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/?$'),
  secret_ref text not null check (secret_ref ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  public_url text check (public_url is null or public_url ~ '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/?$'),
  created_by text not null,
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table engine.repo_targets (
  id uuid primary key default gen_random_uuid(),
  connection_id uuid not null references engine.repo_connections(id),
  gitlab_project_id integer not null check (gitlab_project_id > 0),
  project_path text not null check (project_path ~ '^[A-Za-z0-9][A-Za-z0-9_.-]*(/[A-Za-z0-9][A-Za-z0-9_.-]*)+$' and project_path !~ '\.\.'),
  mirror_key text not null unique check (mirror_key ~ '^gl-[A-Za-z0-9-]{1,64}$'),
  last_check jsonb,
  created_by text not null,
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (connection_id, gitlab_project_id)
);

alter table engine.projects
  add column repo_target_id uuid references engine.repo_targets(id);
alter table engine.projects add constraint projects_repo_target_check
  check (repo_target_id is null or repo_binding = 'gitlab');

alter table engine.user_roles drop constraint user_roles_role_check;
alter table engine.user_roles add constraint user_roles_role_check check (role in ('fleet_admin', 'repo_admin'));
"""


def upgrade() -> None:
    op.execute(SQL)
