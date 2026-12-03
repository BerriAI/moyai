"""Configuration quiescence follows committed native question lifetimes."""

from uuid import UUID

import pytest
from fastapi import HTTPException
from pydantic import TypeAdapter
from pydantic_ai import Agent, Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ToolCallPart
from sqlalchemy import select
from test_bot_clarifications import marker, question
from test_bot_execution import active_bot
from test_bot_resources import connection
from test_bot_tool_placement import approval_tools, model_for
from test_bots import create, person
from test_delegated_sessions import finish

from moyai.bot_clarifications import PENDING
from moyai.bot_configuration_dispatch import BotConfigurationDispatch
from moyai.bot_connection_contracts import BotConnectionGrantRequest
from moyai.bot_contracts import BotMemberRemove
from moyai.bot_execution_models import BotInputReceipt
from moyai.bot_models import Bot
from moyai.bot_resource_models import BotConnectionGrant
from moyai.contracts import NewMessage, PreparedTurn, RunScope
from moyai.delegation import DelegationService
from moyai.models import Effect, Event, Session, Turn
from moyai.questions import text_results


async def live_work(runtime, bot_id):
    async with runtime.database.sessions.begin() as db:
        await db.get(Bot, bot_id, with_for_update=True)
        return await runtime.database.bot_execution.has_live_work(db, {bot_id})


async def test_unanswered_question_is_not_live_work_and_preserves_independent_input_and_answer(runtime, actor):
    member = await person(runtime)
    bot, original, _, pending = await question(runtime, actor, member=member)
    assert (await marker(runtime, original)).kind == PENDING
    assert not await live_work(runtime, bot.id)
    following = await runtime.database.bot_execution.submit(
        member, bot.id, NewMessage(prompt="Independent work.", request_key="independent"),
    )
    assert await live_work(runtime, bot.id)
    assert (await runtime.database.claim_next()).id == following.id
    prepared = await runtime.admission.prepare(following.id)
    assert await live_work(runtime, bot.id)
    await finish(runtime, prepared, "Independent work completed.")
    assert not await live_work(runtime, bot.id)
    assert (await marker(runtime, original)).kind == PENDING
    answer = await runtime.database.resume(
        actor, original.session_id, original.id, "answer", text_results(pending, "Blue"),
    )
    assert (await runtime.database.claim_next()).id == answer.id
    resumed = await runtime.admission.prepare(answer.id)
    assert resumed.scope.actor_id == actor.id and original.id in resumed.prompt
    assert resumed.deferred_results is None


@pytest.mark.parametrize("configuration", ["account", "private_peer"])
async def test_stale_detached_question_cannot_block_fresh_configuration(runtime, actor, configuration):
    member = await person(runtime)
    bot, original, _, pending = await question(runtime, actor, member=member, requester=member)
    current = await runtime.database.bots.read(actor, bot.id)
    await runtime.database.bots.remove_member(
        actor, bot.id, BotMemberRemove(revision=current.revision, user_id=member.id),
    )
    with pytest.raises((HTTPException, PermissionError)):
        await runtime.database.resume(
            member, original.session_id, original.id, "stale-answer", text_results(pending, "Blue"),
        )
    _, prepared = await active_bot(runtime, actor, bot.id, "configuration")
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    if configuration == "account":
        account = await connection(runtime, actor)
        await runtime.database.bot_connection_decisions.request(
            prepared.scope, prepared.scope.root_run_id,
            BotConnectionGrantRequest(kind="github", connection_id=account.id, reason="Inspect this account."),
        )
        kind, source = "bot_connection_decision.", "connection_grant"
    else:
        target = (await create(runtime, actor, "private-target")).bot
        await runtime.database.bot_peers.private.request(
            prepared.scope, prepared.scope.root_run_id, UUID(target.id),
        )
        kind, source = "bot_private_peer.", "peer_connect"
    await finish(runtime, prepared, "Preparing access.")
    assert not await live_work(runtime, bot.id)
    dispatch = BotConfigurationDispatch()
    await dispatch.dispatch(runtime.database)
    await dispatch.dispatch(runtime.database)
    async with runtime.database.sessions() as db:
        decision = await db.scalar(select(Event).where(
            Event.turn_id == prepared.scope.turn_id, Event.kind == kind + "applied",
        ))
        assert decision is not None
        receipts = list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == source)))
        assert len(receipts) == 1 and receipts[0].parent_turn_id == prepared.scope.turn_id
        following = await db.get(Turn, receipts[0].turn_id)
        assert following.actor_id == actor.id and following.status == "queued"
        stale = await db.get(Turn, original.id)
        assert stale.status == "waiting"
        if configuration == "account":
            assert len(list(await db.scalars(select(BotConnectionGrant)))) == 1
    assert (await marker(runtime, original)).kind == PENDING
    assert (await runtime.database.claim_next()).id == following.id
    fresh = await runtime.admission.prepare(following.id)
    await finish(runtime, fresh, "Continued once with fresh authority.")
    await dispatch.dispatch(runtime.database)
    assert not await live_work(runtime, bot.id)
    with pytest.raises((HTTPException, PermissionError)):
        await runtime.database.resume(
            member, original.session_id, original.id, "still-stale", text_results(pending, "Blue"),
        )


@pytest.mark.parametrize("enabled,extra,checkpoint", [
    (False, None, False),
    (True, ToolCallPart("write_file", {}, tool_call_id="approval"), False),
    (True, ToolCallPart("credentials_request", {}, tool_call_id="secure"), False),
    (True, None, True),
], ids=["legacy-question", "mixed-approval", "secure-input", "unsettled-checkpoint"])
async def test_configuration_keeps_attached_or_unsettled_waits_fenced(runtime, actor, enabled, extra, checkpoint):
    bot, original, _, _ = await question(runtime, actor, enabled=enabled, extra=extra, checkpoint=checkpoint)
    assert await live_work(runtime, bot.id)
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, original.session_id)).active_turn == original.id


@pytest.mark.parametrize("waiting", ["question", "approval"])
async def test_configuration_keeps_independent_child_work_and_sdk_approvals_fenced(runtime, actor, waiting):
    bot = (await create(runtime, actor)).bot
    _, parent = await active_bot(runtime, actor, bot.id)
    child = await DelegationService(runtime.database).start(parent.scope, "child", "Inspect the release.")
    await finish(runtime, parent, "Child is working independently.")
    assert await live_work(runtime, bot.id)
    child_turn = await runtime.database.claim_next()
    assert child_turn.session_id == child["session_id"]
    prepared = await runtime.admission.prepare(child_turn.id)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    assert await live_work(runtime, bot.id)
    if waiting == "approval":
        attempts = []
        agent = Agent(
            model_for(ToolCallPart("perform_action", {}, tool_call_id="child-action")),
            deps_type=RunScope, output_type=[str, DeferredToolRequests],
            toolsets=[approval_tools("static", attempts)],
        )
        result = await agent.run("Perform this action.", deps=prepared.scope)
        assert isinstance(result.output, DeferredToolRequests) and result.output.approvals
        assert attempts == []
        conversation = result.conversation
    else:
        conversation = Conversation(
            conversation_id=prepared.scope.conversation_id,
            deferred_tool_requests=DeferredToolRequests(calls=[ToolCallPart(
                "ask_user_question", {"questions": [{"header": "Release", "question": "Which release?",
                                                    "options": [{"label": "Cedar"}, {"label": "Oak"}]}]},
                tool_call_id="child-question",
            )]),
        )
    assert await runtime.database.save_result(
        prepared.scope, conversation=ConversationTypeAdapter.dump_json(conversation).decode(),
        output="", workspace=None, usage={}, deferred=True,
    )
    assert await live_work(runtime, bot.id)
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, child_turn.session_id)).active_turn == child_turn.id
        assert (await db.get(Turn, child_turn.id)).status == "waiting"


@pytest.mark.parametrize("state", ["pending", "review_required"])
async def test_detached_question_never_hides_an_unresolved_effect(runtime, actor, state):
    bot, original, _, _ = await question(runtime, actor)
    async with runtime.database.sessions.begin() as db:
        db.add(Effect(
            id="unresolved", session_id=original.session_id, turn_id=original.id,
            actor_id=actor.id, tool_name="provider_write", arguments=runtime.security.seal("{}"),
            fingerprint="configuration-lifecycle", state=state, reconciliation_required=True,
        ))
    assert await live_work(runtime, bot.id)
    async with runtime.database.sessions.begin() as db:
        (await db.get(Effect, "unresolved")).state = "confirmed"
    assert not await live_work(runtime, bot.id)


@pytest.mark.parametrize("changed", ["missing-preparation", "legacy-mode", "other-turn", "approval-payload"])
async def test_detachment_marker_alone_cannot_release_unverified_waits(runtime, actor, changed):
    bot, original, _, _ = await question(runtime, actor)
    async with runtime.database.sessions.begin() as db:
        turn = await db.get(Turn, original.id)
        if changed == "missing-preparation":
            turn.preparation = None
        elif changed == "approval-payload":
            conversation = ConversationTypeAdapter.validate_json(runtime.security.unseal(turn.conversation))
            conversation.deferred_tool_requests.approvals.append(
                ToolCallPart("provider_write", {}, tool_call_id="approval"),
            )
            turn.conversation = runtime.security.seal(ConversationTypeAdapter.dump_json(conversation))
        else:
            prepared = TypeAdapter(PreparedTurn).validate_json(runtime.security.unseal(turn.preparation))
            if changed == "legacy-mode":
                prepared.scope.bot_clarifications = False
            else:
                prepared.scope.turn_id = "another-turn"
            turn.preparation = runtime.security.seal(TypeAdapter(PreparedTurn).dump_json(prepared))
    assert (await marker(runtime, original)).kind == PENDING
    assert await live_work(runtime, bot.id)
