"""Execution compatibility receipts on isolated PostgreSQL; no provider calls."""

from __future__ import annotations

import os
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from typing import Protocol

import psycopg
import pytest
import test_product_authority as authority_fixtures
from app import native_contract
from app.config import Settings as ProductSettings
from app.database import DatabaseError, PostgresDatabase, runtime_fingerprint
from app.runtime_compatibility import api_fingerprint, background_fingerprint
from app.schema_migrations import migrate
from psycopg import sql
from sqlalchemy import event, text
from sqlalchemy.engine import Connection, ExecutionContext
from sqlalchemy.ext.asyncio import AsyncEngine
from test_product_deployment import environment as environment_fixture
from test_product_deployment import isolated_postgres as isolated_postgres_fixture

from moyai.database import Database
from moyai.models import Session, User
from moyai.product_config import load_product_config
from moyai.product_schema import (
    EXECUTION_COMPATIBILITY_SCHEMA_VERSION,
    GIT_OPERATION_SCHEMA_VERSION,
    GITHUB_WORKFLOW_SCHEMA_VERSION,
    MIGRATIONS,
    SWARM_SCHEMA_VERSION,
    ProductSchemaError,
    migrate_product_schema,
    verify_product_schema,
)

environment = environment_fixture
isolated_postgres = isolated_postgres_fixture
product_database = authority_fixtures.product_database


class ProductDatabase(Protocol):
    source: AsyncEngine
    database: Database
    schema: str


def fingerprints(settings: ProductSettings) -> tuple[str, ...]:
    return (
        runtime_fingerprint(settings), api_fingerprint(settings),
        *(background_fingerprint(settings, role) for role in ("worker", "broker", "coordinator")),
    )


@pytest.mark.parametrize("old_revision", [26, 27])
def test_execution_protocol_changes_all_native_contracts_but_preserves_legacy(
    environment: dict[str, str], monkeypatch: pytest.MonkeyPatch, old_revision: int,
) -> None:
    config = load_product_config(environment)
    assert config is not None
    settings = config.legacy_settings()
    legacy = settings.model_copy(update={"moyai_core": "legacy"})
    assert native_contract.NATIVE_PROTOCOL_REVISION == 28
    current, unchanged = fingerprints(settings), fingerprints(legacy)
    monkeypatch.setattr(native_contract, "NATIVE_PROTOCOL_REVISION", old_revision)
    assert all(new != old for new, old in zip(current, fingerprints(settings), strict=True))
    assert fingerprints(legacy) == unchanged


@pytest.fixture
def native_runtime_settings(isolated_postgres: dict[str, str]) -> ProductSettings:
    config = load_product_config({**isolated_postgres, "MOYAI_RUNTIME_ROLE": "coordinator"})
    assert config is not None
    settings = config.legacy_settings().model_copy(update={"moyai_database_pool_size": 1})
    with psycopg.connect(settings.moyai_database_url, autocommit=True) as connection:
        connection.execute(sql.SQL("CREATE SCHEMA {}").format(sql.Identifier(settings.moyai_database_schema)))
    migrate(settings.model_copy(update={"moyai_database_initialize": True}))
    return settings


@contextmanager
def runtime_owner(settings: ProductSettings, role: str) -> Iterator[PostgresDatabase]:
    selected = settings.model_copy(update={"moyai_runtime_role": role})
    owner = PostgresDatabase(
        selected.moyai_database_url, selected.moyai_database_schema,
        application_instance=True, runtime_role=role, runtime_settings=selected,
        schema_mode="verify", pool_size=1,
    )
    try:
        owner.configure_runtime(selected)
        yield owner
    finally:
        owner.close()


def published_contract(owner: PostgresDatabase) -> dict[str, list[tuple]]:
    return {
        table: owner.owner.execute(sql.SQL("SELECT * FROM {} ORDER BY id").format(sql.Identifier(table))).fetchall()
        for table in (
            "runtime_policy", "runtime_api_policy", "runtime_worker_policy",
            "runtime_broker_policy", "runtime_coordinator_policy",
        )
    }


@pytest.mark.parametrize("role", ["api", "worker", "broker", "coordinator"])
@pytest.mark.parametrize("old_revision", [26, 27])
def test_native_decision_protocol_requires_retirement_of_every_old_role(
    native_runtime_settings: ProductSettings, monkeypatch: pytest.MonkeyPatch, role: str, old_revision: int,
) -> None:
    """Real owner sessions/locks; only the old source-owned revision is substituted."""
    settings = native_runtime_settings
    mismatch = "Drain and stop other runtime owners" if role == "coordinator" else "requires a compatible protocol"
    with ExitStack() as cleanup:
        with monkeypatch.context() as old_source:
            old_source.setattr(native_contract, "NATIVE_PROTOCOL_REVISION", old_revision)
            coordinator = cleanup.enter_context(runtime_owner(settings, "coordinator"))
            owner = coordinator if role == "coordinator" else cleanup.enter_context(runtime_owner(settings, role))
            # Leave exactly this old role holding its real shared runtime lock.
            # Release leadership so rejection proves compatibility exclusion,
            # rather than merely the single-coordinator leadership rule.
            if role == "coordinator":
                coordinator.release_coordinator()
            else:
                coordinator.close()
            original = published_contract(owner)

        with pytest.raises(DatabaseError, match=mismatch), runtime_owner(settings, role):
            pytest.fail(f"Protocol 28 joined a protocol-{old_revision} runtime.")
        with (
            pytest.raises(DatabaseError, match="Drain and stop other runtime owners"),
            runtime_owner(settings, "coordinator"),
        ):
            pytest.fail("An upgrade replaced the contract while an old role was live.")
        with pytest.raises(DatabaseError, match="Another Moyai instance"):
            migrate(settings)  # Existing offline upgrades require the same exclusive lock.
        assert published_contract(owner) == original

        owner.close()
        with runtime_owner(settings, "coordinator") as replacement:
            replacement.release_coordinator()
            upgraded = published_contract(replacement)
            assert upgraded != original
            assert replacement.policy == runtime_fingerprint(settings)
            with runtime_owner(settings, role) as compatible:
                assert compatible.policy == replacement.policy
            with monkeypatch.context() as old_source:
                old_source.setattr(native_contract, "NATIVE_PROTOCOL_REVISION", old_revision)
                with pytest.raises(DatabaseError, match=mismatch), runtime_owner(settings, role):
                    pytest.fail(f"Protocol {old_revision} joined a protocol-28 runtime.")
            assert published_contract(replacement) == upgraded


async def receipts(engine: AsyncEngine, schema: str) -> dict[str, tuple[str, str]]:
    async with engine.connect() as connection:
        rows = (await connection.execute(text(
            f'SELECT version,manifest,applied_at::text FROM "{schema}".moyai_app_schema_versions'
        ))).all()
        return {str(row[0]): (str(row[1]), str(row[2])) for row in rows}


@pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable local PostgreSQL required.")
@pytest.mark.parametrize(("before_version", "after_version", "count"), [
    (GIT_OPERATION_SCHEMA_VERSION, EXECUTION_COMPATIBILITY_SCHEMA_VERSION, 13),
    (SWARM_SCHEMA_VERSION, GITHUB_WORKFLOW_SCHEMA_VERSION, 16),
])
async def test_execution_receipt_preserves_data_and_drain(
    product_database: ProductDatabase, before_version: str, after_version: str, count: int,
) -> None:
    product = product_database
    await migrate_product_schema(
        product.source, schema=product.schema, source_schema="moyai", version=before_version,
    )
    previous = await receipts(product.source, product.schema)
    assert len(previous) == count
    assert dict(MIGRATIONS)[after_version] == frozenset()
    async with product.database.sessions.begin() as db:
        db.add(User(
            id="retained", username="retained", display_name="Retained", password="unused",
            auth_version=7, preferences='{"preserve":true}',
        ))
        await db.flush()
        db.add(Session(id="retained-session", owner_id="retained", title="Retained", model="test"))
        await db.execute(text(
            "UPDATE moyai_product_drain_state SET generation=8,paused=false"
        ))
    with pytest.raises(ProductSchemaError, match="version/manifest differs"):
        await verify_product_schema(product.source, schema=product.schema)
    assert await receipts(product.source, product.schema) == previous

    writes: list[str] = []

    def observe(
        connection: Connection, cursor: object, statement: str, parameters: object,
        context: ExecutionContext, executemany: bool,
    ) -> None:
        operation = statement.lstrip().split(maxsplit=1)[0].upper()
        assert operation not in {"CREATE", "ALTER", "DROP", "TRUNCATE"}, statement
        if operation in {"INSERT", "UPDATE", "DELETE"}:
            writes.append(statement)

    event.listen(product.source.sync_engine, "before_cursor_execute", observe)
    try:
        assert await migrate_product_schema(
            product.source, schema=product.schema, source_schema="moyai",
            version=after_version,
        ) == after_version
        assert len(writes) == 1 and "moyai_app_schema_versions" in writes[0]
        writes.clear()
        await migrate_product_schema(
            product.source, schema=product.schema, source_schema="moyai",
            version=after_version,
        )
        assert writes == []
    finally:
        event.remove(product.source.sync_engine, "before_cursor_execute", observe)

    current = await receipts(product.source, product.schema)
    assert set(current) == {*previous, after_version}
    assert all(current[version] == receipt for version, receipt in previous.items())
    assert current[after_version][0] == previous[before_version][0]
    await verify_product_schema(
        product.source, schema=product.schema, version=after_version,
    )
    async with product.database.sessions() as db:
        user = await db.get(User, "retained")
        session = await db.get(Session, "retained-session")
        assert user is not None and user.auth_version == 7 and user.preferences == '{"preserve":true}'
        assert session is not None and session.owner_id == user.id and session.title == "Retained"
        state = (await db.execute(text(
            "SELECT generation,paused,request_key FROM moyai_product_drain_state"
        ))).one()
        assert tuple(state) == (8, False, "bootstrap")
