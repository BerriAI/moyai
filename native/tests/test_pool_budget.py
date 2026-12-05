from __future__ import annotations

import asyncio
import os

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine
from test_product_deployment import configured
from test_product_deployment import environment as environment_fixture

from moyai.database import Database
from moyai.product_resources import ProductResources
from moyai.security import Security
from moyai.settings import Settings
from moyai.stores import NativeStores

environment = environment_fixture


def test_product_capacity_settings_reach_native_runtime(environment):
    environment.update({
        "MOYAI_DATABASE_POOL_SIZE": "1",
        "TEMPORAL_WORKER_ACTIVITIES": "17",
        "TEMPORAL_WORKFLOW_CACHE_SIZE": "0",
        "TEMPORAL_DISPATCH_CONCURRENCY": "3",
        "TEMPORAL_DISPATCH_BATCH_SIZE": "31",
    })
    settings = Settings(_env_file=None, **configured(environment).native_overrides())
    assert settings.database_pool_size == 1
    assert settings.temporal_worker_activities == 17
    assert settings.temporal_workflow_cache_size == 0
    assert settings.temporal_dispatch_concurrency == 3
    assert settings.temporal_dispatch_batch_size == 31


async def assert_one_connection(engine: AsyncEngine) -> None:
    entered = asyncio.Event()

    async def query() -> int:
        entered.set()
        async with engine.connect() as connection:
            return await connection.scalar(text("SELECT 1"))

    pending = None
    try:
        async with engine.connect() as connection:
            assert await connection.scalar(text("SELECT 1")) == 1
            pending = asyncio.create_task(query())
            await entered.wait()
            await asyncio.sleep(0.1)
            assert not pending.done(), "Pool overflow bypassed the configured connection budget."
        assert await asyncio.wait_for(pending, 3) == 1
    finally:
        if pending is not None and not pending.done():
            pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)


@pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Requires disposable local PostgreSQL.")
async def test_all_native_pools_honor_one_connection_budget(prepared_product_database, environment):
    product = prepared_product_database
    environment.update(
        MOYAI_DATABASE_URL=product.settings.database_url,
        MOYAI_NATIVE_SCHEMA=product.schema,
        MOYAI_DATABASE_POOL_SIZE="1",
    )
    config = configured(environment)
    settings = Settings(_env_file=None, **config.native_overrides())
    database = Database(settings, Security(settings.master_key))
    stores = NativeStores(settings)
    resources = ProductResources(config.legacy_settings(), database.engine)
    pending = None
    try:
        await assert_one_connection(database.engine)
        await assert_one_connection(resources.engine)
        await stores.start(provision=True)
        assert stores.pool is not None
        async with stores.pool.acquire():
            pending = asyncio.create_task(stores.pool.fetchval("SELECT 1"))
            await asyncio.sleep(0.1)
            assert not pending.done(), "Harness bypassed the configured connection budget."
        assert await asyncio.wait_for(pending, 3) == 1
    finally:
        if pending is not None and not pending.done():
            pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)
        await stores.close()
        await database.close()
        await resources.engine.dispose()
