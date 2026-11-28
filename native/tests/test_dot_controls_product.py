"""Product-authorized controls and concurrent receipts on disposable PostgreSQL."""

import asyncio
from types import SimpleNamespace

import pytest
import test_connection_attention_publication as publication
import test_google_attention as enrollment
import test_product_authority as authority
from pydantic_ai.exceptions import ToolFailed
from sqlalchemy import func, select
from test_dot_controls import human

from moyai.dot_contracts import DotItemEdit
from moyai.dot_models import DotItem
from moyai.dot_tools import DotTools
from moyai.models import Effect

pytestmark = publication.pytestmark
admitted_product = publication.admitted_product
automations = publication.automations
canonical_connections = publication.canonical_connections
google = publication.google
connected = publication.connected


async def setup(ctx):
    await enrollment.connect(ctx, "gmail")
    _, prepared = await enrollment.admit(ctx)
    await publication.publish_item(ctx, prepared)
    destination = (await ctx.client.get("/api/dot")).json()["session_id"]
    runtime = SimpleNamespace(database=ctx.product.database)
    caller = await human(runtime, ctx.product.actor, destination)
    controls = DotTools(ctx.product.database, ctx.service)
    item = (await controls.tools.tools["dot_list_items"].function(caller)).items[0]
    return controls, caller, item


async def test_product_controls_keep_the_original_admitted_identity(connected):
    controls, caller, item = await setup(connected)
    tools = controls.tools.tools
    assert await controls.available(caller.deps, caller.run_id)
    assert (await tools["dot_get_item"].function(caller, item.id)).id == item.id
    changed = await tools["dot_update_item"].function(
        caller, item.id, DotItemEdit(revision=item.revision, state="dismissed"),
    )
    assert changed.state == "dismissed"
    status = await tools["dot_attention_status"].function(caller)
    assert status.scheduling_available and status.checks[0].coverage == "complete"
    response = await connected.client.get("/api/dot/activity")
    assert response.status_code == 200 and response.json() == status.model_dump(mode="json")


async def test_concurrent_product_tool_redelivery_commits_one_owner_revision(connected):
    controls, caller, item = await setup(connected)
    change = DotItemEdit(revision=item.revision, state="dismissed")
    edit = controls.tools.tools["dot_update_item"].function
    first, second = await asyncio.gather(edit(caller, item.id, change), edit(caller, item.id, change))
    assert first == second and first.revision == item.revision + 1
    async with connected.product.database.sessions() as db:
        assert (await db.get(DotItem, item.id)).owner_revision == 1
        assert await db.scalar(select(func.count()).select_from(Effect)) == 1


async def test_product_authority_change_prevents_control_and_receipt_replay(connected):
    controls, caller, item = await setup(connected)
    edit = controls.tools.tools["dot_update_item"].function
    change = DotItemEdit(revision=item.revision, state="dismissed")
    await edit(caller, item.id, change)
    await authority.demote(connected.product)
    with pytest.raises((PermissionError, ToolFailed)):
        await edit(caller, item.id, change)
    with pytest.raises((PermissionError, ToolFailed)):
        await controls.tools.tools["dot_attention_status"].function(caller)
