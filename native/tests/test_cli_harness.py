"""A session's coding CLI is chosen at creation and carried to every prepared turn."""

from __future__ import annotations

import os
from uuid import uuid4

import pytest
import test_product_authority as fixtures
from fastapi import HTTPException

from moyai.api_views import session_view
from moyai.contracts import NewMessage, NewSession

pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable local PostgreSQL required.")
product_database = fixtures.product_database
admitted_product = fixtures.admitted_product


async def test_session_harness_reaches_the_prepared_turn(admitted_product):
    database, actor = admitted_product.database, admitted_product.actor
    session = await database.create_session(actor, NewSession(harness="claude_code"))
    assert session_view(session)["harness"] == "claude_code"
    turn = await database.admission.submit(
        actor, session.id, NewMessage(prompt="Fix the build.", request_key=str(uuid4())),
    )
    assert (await database.claim_next()).id == turn.id

    prepared = await database.admission.prepare(turn.id)

    assert prepared.harness == "claude_code" and prepared.execution == "central"
    built_in = await database.create_session(actor, NewSession())
    assert built_in.harness is None and session_view(built_in)["harness"] is None


async def test_coding_clis_need_a_modal_computer(admitted_product):
    database, actor = admitted_product.database, admitted_product.actor
    database.settings = database.settings.model_copy(update={"sandbox_provider": "kubernetes"})

    with pytest.raises(HTTPException) as refused:
        await database.create_session(actor, NewSession(harness="codex"))

    assert refused.value.status_code == 422
    assert (await database.create_session(actor, NewSession())).harness is None
