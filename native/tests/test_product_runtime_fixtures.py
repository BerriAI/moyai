"""The shared test runtime on the product layer: one process, a PostgreSQL database copied from a template."""

import os

import pytest

from moyai.contracts import NewMessage, NewSession

pytestmark = pytest.mark.skipif(
    not os.getenv("MOYAI_TEST_POSTGRES"), reason="Set a disposable local PostgreSQL URL.",
)


async def test_the_product_runtime_admits_a_private_turn_for_its_administrator(product_runtime, product_actor):
    runtime, actor = product_runtime, product_actor
    assert runtime.product is not None and (actor.id, actor.role) == ("account:admin", "admin")
    session = await runtime.database.create_session(actor, NewSession(visibility="private"))
    turn = await runtime.admission.submit(actor, session.id, NewMessage(prompt="Perform the task.", request_key="one"))
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(turn.id)
    assert prepared.scope.actor_id == actor.id
