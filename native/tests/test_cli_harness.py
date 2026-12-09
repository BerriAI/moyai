"""A session's coding CLI is chosen at creation and carried to every prepared turn."""

from __future__ import annotations

import os
from uuid import uuid4

import pytest
import test_product_authority as fixtures
from fastapi import HTTPException
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ToolCallPart

from moyai.api_views import session_view
from moyai.contracts import NewMessage, NewSession
from moyai.harness_turn import answered
from moyai.models import Session, Turn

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


async def test_cli_turn_takes_messages_sent_mid_turn_and_the_rest_run_as_the_next_turn(admitted_product):
    database, actor = admitted_product.database, admitted_product.actor
    session = await database.create_session(actor, NewSession(harness="codex"))

    async def message(prompt: str, **sent: str) -> Turn:
        return await database.admission.submit(
            actor, session.id, NewMessage(prompt=prompt, request_key=str(uuid4()), **sent),
        )

    turn = await message("Fix the build.")
    assert (await database.claim_next()).id == turn.id
    prepared = await database.admission.prepare(turn.id)
    taken, late = await message("Use tabs.", mode="asap"), await message("And spaces.", mode="asap")
    assert await database.steering_inputs(turn.id) == [taken.id, late.id]
    # The turn hands these to the CLI itself, so the worker's scan does not signal its workflow.
    assert await database.pending_steering() == []
    assert (await database.prepare_steering(turn.id, taken.id)).prompt == "Use tabs."

    # The CLI took the first message; its turn ended before the second.
    await database.steering_receipt(taken.id, turn.id)
    assert await database.steering_inputs(turn.id) == [late.id]
    assert await database.save_result(prepared.scope, conversation="{}", output="Done.", workspace=None, usage={})

    async with database.sessions() as db:
        taken, late = await db.get(Turn, taken.id), await db.get(Turn, late.id)
    assert (taken.status, taken.parent_turn) == ("included", turn.id)
    assert (late.status, late.parent_turn) == ("queued", None)


@pytest.mark.parametrize("harness", ["codex", None])
async def test_failed_turn_ends_the_message_it_took_and_hands_on_the_one_it_did_not(admitted_product, harness):
    database, actor = admitted_product.database, admitted_product.actor
    session = await database.create_session(actor, NewSession(harness=harness))
    turn = await database.admission.submit(actor, session.id, NewMessage(prompt="Fix it.", request_key=str(uuid4())))
    assert (await database.claim_next()).id == turn.id
    await database.admission.prepare(turn.id)
    taken, late = [await database.admission.submit(
        actor, session.id, NewMessage(prompt=prompt, request_key=str(uuid4()), mode="asap"),
    ) for prompt in ("Use tabs.", "And spaces.")]
    await database.steering_receipt(taken.id, turn.id)

    await database.fail(turn.id, "The turn ended without an answer.")

    (child, parent), = await database.pending_steering()
    assert (child.id, child.status, parent.id, parent.status) == (late.id, "steering", turn.id, "failed")
    async with database.sessions() as db:
        taken = await db.get(Turn, taken.id)
    # Left as taken, it would keep the chat busy for a goal or a delegated task until Stop.
    assert taken.status == "included" and taken.finished_at


async def test_turn_whose_answer_is_refused_ends_the_message_it_took(admitted_product):
    database, actor = admitted_product.database, admitted_product.actor
    session = await database.create_session(actor, NewSession(harness="codex"))
    turn = await database.admission.submit(actor, session.id, NewMessage(prompt="Fix it.", request_key=str(uuid4())))
    assert (await database.claim_next()).id == turn.id
    await database.admission.prepare(turn.id)
    taken = await database.admission.submit(
        actor, session.id, NewMessage(prompt="Use tabs.", request_key=str(uuid4()), mode="asap"),
    )
    await database.steering_receipt(taken.id, turn.id)

    # What the workflow does when the answer may no longer be published; nobody pressed Stop.
    await database.stopped(turn.id)

    async with database.sessions() as db:
        turn, taken = await db.get(Turn, turn.id), await db.get(Turn, taken.id)
    assert (turn.status, taken.status, bool(taken.finished_at)) == ("stopped", "stopped", True)


async def test_cli_question_holds_the_chat_until_the_person_answers_and_their_answer_is_the_next_turn(admitted_product):
    database, actor = admitted_product.database, admitted_product.actor
    session = await database.create_session(actor, NewSession(harness="claude_code"))
    turn = await database.admission.submit(actor, session.id, NewMessage(prompt="Paint it.", request_key=str(uuid4())))
    assert (await database.claim_next()).id == turn.id
    scope = (await database.admission.prepare(turn.id)).scope
    # What a CLI turn saves when the CLI ends it to ask the person.
    asked = Conversation(conversation_id=scope.conversation_id, deferred_tool_requests=DeferredToolRequests(calls=[
        ToolCallPart("ask_user_question", {"questions": [{
            "header": "Color", "question": "Which color?", "options": [{"label": "Red"}, {"label": "Blue"}],
        }]}, "toolu_1"),
    ]))
    assert await database.save_result(
        scope, conversation=ConversationTypeAdapter.dump_json(asked).decode(), output="", workspace=None, usage={},
        deferred=True,
    )
    async with database.sessions() as db:
        assert (await db.get(Session, session.id)).status == "waiting"

    reply = await database.admission.submit(
        actor, session.id, NewMessage(prompt="Teal", request_key=str(uuid4()), reply_to=turn.id),
    )

    assert (await database.claim_next()).id == reply.id
    prepared = await database.admission.prepare(reply.id)
    # The turn that carries the answer runs the same CLI, with no prompt of its own.
    assert (prepared.harness, prepared.prompt) == ("claude_code", "")
    pending = ConversationTypeAdapter.validate_json(prepared.conversation).deferred_tool_requests
    assert answered(pending, prepared.deferred_results) == {"Which color?": "Teal"}
    async with database.sessions() as db:
        assert (await db.get(Turn, turn.id)).status == "resumed"
