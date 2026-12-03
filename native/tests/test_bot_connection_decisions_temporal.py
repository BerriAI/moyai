"""Activated SDK/Temporal account decisions; controlled models are supplementary."""

import asyncio

import pytest
from fastapi import HTTPException
from pydantic import TypeAdapter
from pydantic_ai.capabilities import LocalWorkspace, Toolset
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart, UserPromptPart
from sqlalchemy import select
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bot_execution import share
from test_bot_resources import connection
from test_bot_tool_placement import approval_tools
from test_bots import create, person
from test_bundled_skills_startup import scripted_model
from test_temporal_capacity import routed_marker

from moyai.agent import make_agent
from moyai.bot_connection_contracts import BotConnectionGiveDecision
from moyai.bot_connection_decisions import PREFIX
from moyai.bot_execution_models import BotInputReceipt, BotRuntimeState, BotTurnAuthority
from moyai.bot_resource_models import BotConnectionGrant, BotSecretRequestIndex
from moyai.contracts import NewMessage, PreparedTurn
from moyai.models import Effect, Event, Message, Session, Turn
from moyai.storage import encrypted_converter
from moyai.worker import dispatch_once, make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import BOT_CLARIFICATIONS_VERSION, TurnWorkflow


async def test_activated_account_consent_dispatch_and_current_history_replay_once(runtime, actor):
    bot = (await create(runtime, actor)).bot
    requester = await person(runtime)
    await share(runtime, actor, bot, requester)
    account = await connection(runtime, requester)
    model_steps, provider_writes = [], []
    actions = approval_tools(
        "static", provider_writes, name="write_release", toolset_id="connection_test_provider",
    )

    def respond(messages, info):
        prompt = next(
            part.content for message in reversed(messages) for part in reversed(message.parts)
            if isinstance(part, UserPromptPart) and isinstance(part.content, str)
        )
        if "OTHER_SENDER_INPUT" in prompt:
            model_steps.append("other_sender")
            return ModelResponse(parts=[TextPart("CURRENT_SHARED_NOTE: release cedar.")])
        if "Account access is ready." not in prompt:
            model_steps.append("request")
            assert model_steps == ["request"]  # The output tool ends this SDK run.
            assert "bot_connection_request" in {tool.name for tool in info.output_tools}
            return ModelResponse(parts=[ToolCallPart(
                "bot_connection_request",
                {"request": {"action": "grant", "kind": "github", "reason": "Inspect the requested release."}},
                tool_call_id="request-account",
            )])
        assert "CURRENT_SHARED_NOTE: release cedar." in str(messages)
        returned = [
            part for message in messages for part in message.parts if isinstance(part, ToolReturnPart)
        ]
        action = next((part for part in returned if part.tool_name == "write_release"), None)
        if action is None:
            model_steps.append("action_requires_approval")
            return ModelResponse(parts=[ToolCallPart("write_release", {}, tool_call_id="unapproved-write")])
        # Consent to an account cannot approve an action in the coordinator.
        assert action.outcome == "failed" and "managed child" in str(action.content)
        inventory = next((part for part in returned if part.tool_name == "bot_connection_grants"), None)
        if inventory is None:
            model_steps.append("fresh_inventory")
            assert "bot_connection_grants" in {tool.name for tool in info.function_tools}
            return ModelResponse(parts=[ToolCallPart("bot_connection_grants", {}, tool_call_id="granted-account")])
        assert inventory.outcome == "success" and account.id in str(inventory.content)
        model_steps.append("complete")
        return ModelResponse(parts=[TextPart("Continued the original request with release cedar; no write approved.")])

    runtime.models = {"test": scripted_model(respond)}
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects, models=runtime.models,
        workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
        product_capabilities=[Toolset(actions, id="connection_test_provider")],
    )
    turn = await runtime.database.bot_execution.submit(requester, bot.id, NewMessage(
        prompt="Request the account needed to inspect this release.", request_key="account-request",
    ))
    decisions = runtime.database.bot_connection_decisions
    converter = encrypted_converter(runtime.security, runtime.objects)
    histories = []
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime):
            await dispatch_once(runtime)
            first = environment.client.get_workflow_handle(turn.workflow_id)
            assert (await asyncio.wait_for(first.result(), 45))["status"] == "completed"
            histories.append(await first.fetch_history())
            async with runtime.database.sessions() as db:
                original = await db.get(Turn, turn.id)
                assert original.result_accepted and original.deferred_results is None
                prepared = TypeAdapter(PreparedTurn).validate_json(runtime.security.unseal(original.preparation))
                assert prepared.scope.actor_id == requester.id and prepared.scope.bot.resources == []
                original_authority = (await db.get(BotTurnAuthority, turn.id)).authority
                session = await db.get(Session, turn.session_id)
                assert session.active_turn is None and session.status == "idle"
                event = await db.scalar(select(Event).where(Event.identity == PREFIX + turn.id))
                assert event is not None and decisions._load(event).state == "pending"
                event_id = event.id
                assert not list(await db.scalars(select(BotConnectionGrant)))
                assert not list(await db.scalars(select(Effect)))
            assert model_steps == ["request"] and provider_writes == []
            # The first run is finished; another sender can update shared history
            # while the original requester still owns the account decision.
            other = await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(
                prompt="OTHER_SENDER_INPUT: the release is cedar.", request_key="other-sender",
            ))
            assert other.session_id == turn.session_id
            await dispatch_once(runtime)
            second = environment.client.get_workflow_handle(other.workflow_id)
            assert (await asyncio.wait_for(second.result(), 45))["status"] == "completed"
            histories.append(await second.fetch_history())

        # A replacement worker uses the durable decision, not the first SDK run.
        view = await decisions.review(requester, event_id)
        assert view.can_decide and [choice.id for choice in view.choices] == [account.id]
        consent = BotConnectionGiveDecision(
            revision=view.revision, bot_revision=view.bot_revision, connection_id=account.id,
            connection_revision=account.revision, acknowledge_access=True,
        )
        with pytest.raises(HTTPException) as wrong_giver:
            await decisions.decide(actor, event_id, consent)
        assert wrong_giver.value.status_code == 404
        await decisions.decide(requester, event_id, consent)
        with pytest.raises(HTTPException) as duplicate:
            await decisions.decide(requester, event_id, consent)
        assert duplicate.value.status_code == 409
        async with make_worker(runtime):
            await dispatch_once(runtime)
            async with runtime.database.sessions() as db:
                event = await db.get(Event, event_id)
                value = decisions._load(event)
                assert value.state == "applied" and value.result is not None
                following = await db.get(Turn, value.result.turn_id)
                assert following.actor_id == requester.id and following.session_id == turn.session_id
                assert following.connector_budget_root == turn.id
                authority = await runtime.database.bot_execution.saved(db, following)
                receipt = await db.get(BotInputReceipt, authority.input_id)
                assert receipt.source == "connection_grant" and receipt.parent_turn_id == turn.id
                assert receipt.sender_id == requester.id and authority.payer_id == actor.id
                grant = await db.get(BotConnectionGrant, value.result.grant_id)
                assert grant.giver_id == requester.id and grant.connection_id == account.id
                assert [(item.id, item.revision) for item in authority.resources] == [(grant.id, grant.revision)]
                assert (await db.get(BotTurnAuthority, turn.id)).authority == original_authority
                assert not (await db.get(BotSecretRequestIndex, event_id)).active
                message = await db.scalar(select(Message).where(Message.identity == "user:" + following.id))
                assert message.role == "system" and message.author_id is None
                assert (await db.get(BotRuntimeState, bot.id)).session_id == turn.session_id
            await dispatch_once(runtime)
            last = environment.client.get_workflow_handle(following.workflow_id)
            assert (await asyncio.wait_for(last.result(), 45))["status"] == "completed"
            histories.append(await last.fetch_history())
            # Repeated dispatch cannot grant again or publish another continuation.
            await dispatch_once(runtime)
            await dispatch_once(runtime)
            async with runtime.database.sessions() as db:
                saved = await db.get(Turn, following.id)
                fresh = TypeAdapter(PreparedTurn).validate_json(runtime.security.unseal(saved.preparation))
                assert fresh.scope.actor_id == requester.id
                assert fresh.scope.conversation_id == prepared.scope.conversation_id
                assert [item.id for item in fresh.scope.grants] == [account.id]
                assert await runtime.database.human_origin(db, fresh.scope) == turn.id
                assert len(list(await db.scalars(select(BotConnectionGrant)))) == 1
                receipts = list(await db.scalars(select(BotInputReceipt)))
                assert len(receipts) == 3
                assert [item.turn_id for item in receipts if item.source == "connection_grant"] == [following.id]
                assert len(list(await db.scalars(select(Event).where(Event.identity == PREFIX + turn.id)))) == 1
                assert len(list(await db.scalars(select(Turn)))) == 3
                assert not list(await db.scalars(select(Effect)))
        expected = ["request", "other_sender", "action_requires_approval", "fresh_inventory", "complete"]
        assert model_steps == expected and provider_writes == []
        for history in histories:
            assert routed_marker(history, BOT_CLARIFICATIONS_VERSION)
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)
        assert model_steps == expected and provider_writes == []
