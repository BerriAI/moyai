"""Explicit fresh-install schema preparation; no application or worker startup."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Mapping
from contextlib import asynccontextmanager

import psycopg
from app.db import database as source_io
from psycopg import sql

from .deployment_config import InstallationError

SCHEMA_OPERATION_TIMEOUT_SECONDS = 300


@asynccontextmanager
async def installation_lock(values: Mapping[str, str]):
    connection = await psycopg.AsyncConnection.connect(
        values["MOYAI_DATABASE_URL"], connect_timeout=5, autocommit=True,
    )
    try:
        cursor = await connection.execute(
            "SELECT pg_try_advisory_lock(hashtextextended(%s,0))",
            ("moyai-install:" + values["MOYAI_NATIVE_DATABASE_SCHEMA"],),
        )
        row = await cursor.fetchone()
        if not row or not row[0]:
            raise InstallationError("Another installer owns this database namespace; wait for it to finish.")
        yield
    finally:
        # Autocommit owns no transaction to settle. Close even during cancellation
        # instead of depending on a context manager's commit/rollback completing.
        await connection.close()


def require_empty(values: Mapping[str, str]) -> None:
    schemas = [values["MOYAI_NATIVE_DATABASE_SCHEMA"], values["MOYAI_DATABASE_SCHEMA"]]
    with psycopg.connect(values["MOYAI_DATABASE_URL"], connect_timeout=5) as connection:
        for schema in schemas:
            populated = connection.execute(
                "SELECT 1 FROM pg_class WHERE relnamespace=to_regnamespace(%s) LIMIT 1", (schema,),
            ).fetchone()
            if populated:
                raise InstallationError(
                    "The target schema already contains data. Restore installation.json or use the reviewed migration procedure."
                )


@asynccontextmanager
async def provision_scope(
    values: Mapping[str, str], *, fresh: bool, installation=None,
    before_migrate: Callable | None = None,
):
    from app.schema_migrations import migration_scope

    from .product_config import _source_settings, load_product_config
    from .product_start import prepare_native_schema

    schema = values["MOYAI_DATABASE_SCHEMA"]
    if fresh:
        def create_schema() -> None:
            with psycopg.connect(values["MOYAI_DATABASE_URL"], connect_timeout=5) as connection:
                connection.execute(sql.SQL("CREATE SCHEMA IF NOT EXISTS {}").format(sql.Identifier(schema)))
        await source_io(create_schema)
    migration = {
        **values, "MOYAI_CORE": "legacy", "MOYAI_RUNTIME_ROLE": "standalone",
        "MOYAI_DATABASE_INITIALIZE": str(fresh).lower(), "MOYAI_SCHEMA_MODE": "auto",
        "MOYAI_SEPARATE_BROKER": "false", "MOYAI_COORDINATOR_HANDOFF": "false",
    }
    scope = migration_scope(_source_settings(migration), before_migrate=before_migrate)
    entered = False

    def enter():
        nonlocal entered
        receipt = scope.__enter__()
        entered = True
        return receipt

    try:
        async with asyncio.timeout(SCHEMA_OPERATION_TIMEOUT_SECONDS):
            receipt = await source_io(enter)
        config = load_product_config(values, installation=installation)
        assert config is not None
        native = await prepare_native_schema(config, apply=True)
        yield {"product": receipt, "native": native}
    finally:
        if entered:
            await source_io(lambda: scope.__exit__(None, None, None))


async def provision(values: Mapping[str, str], *, fresh: bool, installation=None) -> dict:
    """Compatibility adapter for callers with no installation receipt to commit."""
    async with provision_scope(values, fresh=fresh, installation=installation) as receipt:
        return receipt


@asynccontextmanager
async def stopped_runtime(values: Mapping[str, str]):
    """Read-only checkpoint verification excludes every canonical runtime owner."""
    from app.database import RUNTIME_LOCK_CLASS

    connection = await psycopg.AsyncConnection.connect(
        values["MOYAI_DATABASE_URL"], connect_timeout=5, autocommit=True,
    )
    try:
        cursor = await connection.execute(
            "SELECT pg_try_advisory_lock(%s::int, %s::regnamespace::oid::int)",
            (RUNTIME_LOCK_CLASS, values["MOYAI_DATABASE_SCHEMA"]),
        )
        row = await cursor.fetchone()
        if not row or not row[0]:
            raise InstallationError("Stop every application owner before verifying the checkpoint.")
        yield
    finally:
        await connection.close()


async def verify(values: Mapping[str, str], *, installation=None) -> dict:
    from .product_config import load_product_config
    from .product_start import prepare_native_schema

    config = load_product_config(values, installation=installation)
    assert config is not None
    return await prepare_native_schema(config, apply=False)
