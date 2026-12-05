"""Product-authorized controls and concurrent receipts on disposable PostgreSQL."""

from types import SimpleNamespace

import test_connection_attention_publication as publication
import test_google_attention as enrollment
from test_dot_controls import human

from moyai.dot_tools import DotTools

pytestmark = publication.pytestmark
admitted_product = publication.admitted_product
automations = publication.automations
canonical_connections = publication.canonical_connections
google = publication.google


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
