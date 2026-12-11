from __future__ import annotations

from alembic import context
from sqlalchemy import create_engine

url = context.config.attributes["url"]
engine = create_engine(url, connect_args={"gssencmode": "disable"})
with engine.connect() as connection:
    context.configure(connection=connection, version_table_schema="engine", transaction_per_migration=True)
    with context.begin_transaction():
        context.run_migrations()
engine.dispose()
