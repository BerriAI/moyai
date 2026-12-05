"""Assembled native API/agent/worker with real PostgreSQL and Temporal.

The controlled model and identity-only product fixture supplement the parent's
deployed product/provider proof; they do not qualify a production cutover.
"""

from __future__ import annotations

import os

import pytest
import test_product_automations as fixtures
from test_product_deployment import configured
from test_product_deployment import environment as source_environment

from moyai.runtime import Runtime
from moyai.settings import Settings

pytestmark = pytest.mark.skipif(
    not os.getenv("MOYAI_TEST_POSTGRES"), reason="Set a disposable local PostgreSQL URL.",
)
product_database = fixtures.product_database
admitted_product = fixtures.admitted_product
automations = fixtures.automations
environment = source_environment


async def test_existing_runtime_constructs_one_canonical_automation_service(automations, environment):
    ctx = automations
    environment.update(
        MOYAI_DATABASE_URL=ctx.product.settings.database_url,
        MOYAI_NATIVE_SCHEMA=ctx.product.schema,
        MOYAI_PRODUCT_LOCAL_REHEARSAL="true", MOYAI_RUNTIME_ROLE="standalone",
        MOYAI_COORDINATOR_HANDOFF="false", MOYAI_SEPARATE_BROKER="false",
    )
    runtime = Runtime(Settings(_env_file=None), product_config=configured(environment))
    try:
        assert runtime.product is not None
        assert runtime.product_automations is not None
        assert runtime.product_automations.database is runtime.database
        assert runtime.product_automations.identity is runtime.product_identity
        assert runtime.product_automations.connections is runtime.product_connections
        assert runtime.database.product_connections is runtime.product_connections
        assert runtime.product_automations.events is not None
        assert runtime.product_automations.queue == runtime.settings.temporal_queue
        assert not runtime.settings.data_dir.exists()
    finally:
        await runtime.close()
