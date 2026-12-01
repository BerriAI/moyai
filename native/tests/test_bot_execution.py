"""Real admission transactions; model behavior is verified separately in the app."""

import asyncio
import json
from dataclasses import replace

import pytest
from fastapi import HTTPException
from pydantic_ai import Conversation, ConversationTypeAdapter
from pydantic_ai.messages import ModelResponse, TextPart
from sqlalchemy import delete, select, update
from test_bot_resources import access, connection
from test_bots import create, edit_body, person
from test_delegated_sessions import finish

from moyai.bot_contracts import (
    BotConnectionRevoke,
    BotControl,
    BotMemberEdit,
    BotMemberRemove,
    BotPermissions,
)
from moyai.bot_execution_models import BotInputReceipt, BotRuntimeState, BotSession, BotTurnAuthority
from moyai.bot_instructions import BotInstructions
from moyai.bot_models import BotSharedCoordinator
from moyai.contracts import ExecutionContext, NewMessage, RunScope
from moyai.delegation import DelegationService
from moyai.inbound_events import InboundEvent
from moyai.models import Connection, Message, Session, Turn, User
from moyai.workspace_recovery import locked_scope


async def share(runtime, owner, bot, member):
    return await runtime.database.bots.set_member(owner, bot.id, BotMemberEdit(
        revision=bot.revision, username=member.username, permissions=BotPermissions(can_use=True),
        acknowledge_history=True,
    ))


async def authorize(runtime, turn, *, scope=None):
    async with runtime.database.sessions.begin() as db:
        return await runtime.database.bot_execution.authorize(db, await db.get(Turn, turn.id), scope=scope)


async def test_shared_sender_uses_bot_accounts_and_creator_payer(runtime, actor):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    granted = await runtime.database.bot_resources.add(actor, bot.id, access(source))
    member = await person(runtime)
    personal = await connection(runtime, member)
    await share(runtime, actor, await runtime.database.bots.read(actor, bot.id), member)
    turn = await runtime.database.bot_execution.submit(member, bot.id, NewMessage(
        prompt="Check the release.", request_key="shared",
    ))
    authority, grants = await authorize(runtime, turn)
    assert turn.actor_id == member.id
    assert authority.payer_id == actor.id and authority.sender_auth_version == member.auth_version
    assert [grant.id for grant in grants] == [source.id]
    assert personal.id not in turn.connections
    assert [ref.id for ref in authority.resources] == [granted.id]
    async with runtime.database.sessions() as db:
        session = await db.get(Session, turn.session_id)
        message = await db.scalar(select(Message).where(Message.turn_id == turn.id))
        receipt = await db.get(BotInputReceipt, authority.input_id)
        assert session.owner_id == actor.id and session.surface == "bot"
        assert message.author_id == member.id and message.role == "user"
        assert receipt.sender_id == member.id and receipt.turn_id == turn.id
    assert await runtime.database.list_sessions(actor) == []
    assert (await runtime.database.session(member, turn.session_id)).id == turn.session_id


async def test_retries_are_one_atomic_input_and_conflicting_keys_are_rejected(runtime, actor):
    bot = (await create(runtime, actor)).bot
    body = NewMessage(prompt="Check the release.", request_key="duplicate")
    turns = await asyncio.gather(*(
        runtime.database.bot_execution.submit(actor, bot.id, body) for _ in range(3)
    ))
    assert len({turn.id for turn in turns}) == 1
    with pytest.raises(HTTPException) as denied:
        await runtime.database.bot_execution.submit(actor, bot.id, body.model_copy(update={"prompt": "Another task"}))
    assert denied.value.status_code == 409
    async with runtime.database.sessions() as db:
        for table in (BotInputReceipt, BotSession, BotTurnAuthority, Turn, Message):
            assert len(list(await db.scalars(select(table)))) == 1


async def test_failed_submission_rolls_back_receipt_and_coordinator(runtime, actor):
    bot = (await create(runtime, actor)).bot
    body = NewMessage(prompt="Read attachment.", request_key="atomic", attachments=["missing"])
    with pytest.raises(HTTPException):
        await runtime.database.bot_execution.submit(actor, bot.id, body)
    async with runtime.database.sessions() as db:
        state = await db.get(BotRuntimeState, bot.id)
        assert state.session_id is None
        for table in (BotInputReceipt, BotSession, BotTurnAuthority, Session, Turn):
            assert not list(await db.scalars(select(table)))
    turn = await runtime.database.bot_execution.submit(actor, bot.id, body.model_copy(update={"attachments": []}))
    assert await authorize(runtime, turn)


@pytest.mark.parametrize("override", [
    {"connections": ["personal"]}, {"model": "test"},
])
async def test_request_cannot_select_ambient_authority(runtime, actor, override):
    bot = (await create(runtime, actor)).bot
    body = NewMessage(prompt="Task", request_key="authority").model_copy(update=override)
    with pytest.raises(HTTPException) as denied:
        await runtime.database.bot_execution.submit(actor, bot.id, body)
    assert denied.value.status_code == 422
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotInputReceipt)))


async def test_web_admission_rejects_a_transport_event(runtime, actor):
    bot = (await create(runtime, actor)).bot
    body = NewMessage.from_event(InboundEvent(
        source="slack", sender_id=actor.id, deduplication_key="event", text="Task",
    ))
    with pytest.raises(HTTPException) as denied:
        await runtime.database.bot_execution.submit(actor, bot.id, body)
    assert denied.value.status_code == 422


async def test_config_changes_do_not_replace_admitted_instructions(runtime, actor):
    settings = await create(runtime, actor)
    turn = await runtime.database.bot_execution.submit(actor, settings.bot.id, NewMessage(
        prompt="Task", request_key="snapshot",
    ))
    await runtime.database.bots.edit(actor, settings.bot.id, edit_body(settings, instructions="New instructions."))
    authority, _ = await authorize(runtime, turn)
    assert authority.settings_revision == 1
    async with runtime.database.sessions() as db:
        row = await db.get(BotTurnAuthority, turn.id)
        assert json.loads(runtime.security.unseal(row.instructions))["instructions"] == "Ask before publishing."
        assert "Ask before publishing" not in row.instructions


@pytest.mark.parametrize("change", ["membership", "pause", "payer", "sender", "connection"])
async def test_live_revocation_fences_original_work(runtime, actor, change):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    await runtime.database.bot_resources.add(actor, bot.id, access(source))
    member = await person(runtime)
    await share(runtime, actor, await runtime.database.bots.read(actor, bot.id), member)
    turn = await runtime.database.bot_execution.submit(member, bot.id, NewMessage(prompt="Task", request_key="fence"))
    assert await authorize(runtime, turn)
    if change == "membership":
        await runtime.database.bots.remove_member(actor, bot.id, BotMemberRemove(revision=3, user_id=member.id))
    elif change == "pause":
        await runtime.database.bots.control(actor, bot.id, BotControl(revision=3, action="pause"))
        await runtime.database.bots.control(actor, bot.id, BotControl(revision=4, action="resume"))
    else:
        async with runtime.database.sessions.begin() as db:
            if change == "connection":
                await db.execute(update(Connection).where(Connection.id == source.id).values(enabled=False))
            else:
                user_id = actor.id if change == "payer" else member.id
                await db.execute(update(User).where(User.id == user_id).values(auth_version=User.auth_version + 1))
    with pytest.raises((PermissionError, HTTPException)):
        await authorize(runtime, turn)


async def test_forged_scope_and_rebound_turn_cannot_acquire_saved_authority(runtime, actor):
    bot = (await create(runtime, actor)).bot
    turn = await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(prompt="Task", request_key="one"))
    authority, grants = await authorize(runtime, turn)
    scope = RunScope(
        turn.session_id, turn.id, actor.id, turn.model, grants, "private", "bot",
        execution_context=ExecutionContext("bot", "bot"), bot=authority,
    )
    assert await authorize(runtime, turn, scope=scope)
    for altered in (
        replace(scope, bot=None), replace(scope, bot=replace(authority, payer_id="another")),
        replace(scope, bot=replace(authority, audience="another")),
        replace(scope, execution_context=ExecutionContext("private", "web")),
        replace(scope, actor_id="someone"), replace(scope, session_id="another"),
    ):
        with pytest.raises(PermissionError):
            await authorize(runtime, turn, scope=altered)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(BotInputReceipt).where(BotInputReceipt.id == authority.input_id).values(turn_id=None))
    with pytest.raises(PermissionError, match="original input"):
        await authorize(runtime, turn)


async def test_generic_chat_submission_and_deletion_cannot_bypass_bot_controls(runtime, actor):
    bot = (await create(runtime, actor)).bot
    turn = await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(prompt="Task", request_key="bot"))
    for operation in (
        runtime.admission.submit(actor, turn.session_id, NewMessage(prompt="Bypass", request_key="ordinary")),
        runtime.database.delete_session(actor, turn.session_id),
    ):
        with pytest.raises(HTTPException) as denied:
            await operation
        assert denied.value.status_code == 409
    async with runtime.database.sessions() as db:
        assert not (await db.get(Session, turn.session_id)).deleted
        assert len(list(await db.scalars(select(Turn)))) == 1


async def test_prepare_preserves_sender_and_bot_authority(runtime, actor):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    turn = await runtime.database.bot_execution.submit(member, bot.id, NewMessage(prompt="Task", request_key="prepare"))
    assert (await runtime.database.claim_next()).id == turn.id
    prepared = await runtime.admission.prepare(turn.id)
    assert prepared.scope.actor_id == member.id and prepared.scope.bot.payer_id == actor.id
    assert prepared.scope.authority == ExecutionContext("bot", "bot")
    assert (await runtime.admission.prepare(turn.id)).scope == prepared.scope


async def active_bot(runtime, actor, bot_id, key="active"):
    turn = await runtime.database.bot_execution.submit(actor, bot_id, NewMessage(prompt="Task", request_key=key))
    assert (await runtime.database.claim_next()).id == turn.id
    return turn, await runtime.admission.prepare(turn.id)


async def test_history_is_not_reintroduced_after_resource_revocation_while_saved_bot_memory_persists(runtime, actor):
    bot = (await create(runtime, actor)).bot
    async with runtime.database.sessions.begin() as db:
        await db.execute(delete(BotSharedCoordinator).where(BotSharedCoordinator.bot_id == bot.id))
    member = await person(runtime)
    source = await connection(runtime, actor)
    resource = await runtime.database.bot_resources.add(actor, bot.id, access(source))
    await share(runtime, actor, await runtime.database.bots.read(actor, bot.id), member)
    turn, first = await active_bot(runtime, actor, bot.id)
    history = ConversationTypeAdapter.dump_json(Conversation(
        conversation_id=first.scope.conversation_id,
        messages=[ModelResponse(parts=[TextPart("Resource-specific secret context.")])],
    )).decode()
    assert await runtime.database.save_result(
        first.scope, conversation=history, output="Resource-specific secret context.", workspace=None, usage={},
    )
    await runtime.database.settle(turn.id)
    turn, second = await active_bot(runtime, member, bot.id, key="shared")
    assert second.conversation == history
    assert second.scope.memory_namespace == first.scope.memory_namespace
    await finish(runtime, second, "Shared result.")
    await runtime.database.bot_resources.revoke(actor, bot.id, resource.id, BotConnectionRevoke(revision=1))
    _, third = await active_bot(runtime, member, bot.id, key="revoked")
    assert third.scope.grants == [] and third.conversation is None
    assert third.scope.memory_namespace == second.scope.memory_namespace


async def test_bot_approval_preserves_snapshot_and_cannot_restore_revoked_access(runtime, actor):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    turn, prepared = await active_bot(runtime, member, bot.id)
    assert await runtime.database.save_result(
        prepared.scope, conversation='{"messages":[]}', output="", workspace=None, usage={}, deferred=True,
    )
    resumed = await runtime.database.resume(member, turn.session_id, turn.id, "answer", {"calls": {}})
    assert (await runtime.database.claim_next()).id == resumed.id
    continuation = await runtime.admission.prepare(resumed.id)
    assert continuation.scope.bot.payer_id == actor.id and continuation.scope.actor_id == member.id
    assert continuation.scope.bot.input_id != prepared.scope.bot.input_id
    assert continuation.scope.memory_namespace == prepared.scope.memory_namespace
    async with runtime.database.sessions() as db:
        receipt = await db.get(BotInputReceipt, continuation.scope.bot.input_id)
        assert receipt.source == "approval" and receipt.parent_turn_id == turn.id
    await runtime.database.authorize_scope(continuation.scope)
    await runtime.database.bots.control(actor, bot.id, BotControl(revision=2, action="pause"))
    with pytest.raises(PermissionError):
        await runtime.database.authorize_scope(continuation.scope)


async def test_real_delegation_owns_separate_bot_children_with_inherited_grants_and_payer(runtime, actor):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    parent, prepared = await active_bot(runtime, member, bot.id)
    child = await DelegationService(runtime.database).start(prepared.scope, "child", "Check this bounded assignment.")
    child_turn = await runtime.database.claim_next()
    context = await runtime.admission.prepare(child_turn.id)
    assert context.scope.session_id == child["session_id"] != parent.session_id
    assert context.scope.actor_id == member.id and context.scope.payer_id == actor.id
    assert context.scope.bot.bot_id == bot.id and context.scope.delegation_generated
    assert context.scope.memory_namespace == prepared.scope.memory_namespace
    assert context.scope.conversation_id != prepared.scope.conversation_id
    child_context = json.loads(await BotInstructions(runtime.database).load(context.scope))
    parent_context = json.loads(await BotInstructions(runtime.database).load(prepared.scope))
    assert child_context["configuration"] == parent_context["configuration"]
    assert child_context["request"]["source"] == "delegation"
    assert parent_context["request"]["source"] == "web"
    assert child_context["request"]["sender_id"] == member.id
    await runtime.database.authorize_scope(context.scope)
    async with runtime.database.sessions.begin() as db:
        session, _ = await locked_scope(runtime.database, db, context.scope, status="running")
        assert session.owner_id == actor.id and session.surface == "bot"
        message = await db.scalar(select(Message).where(Message.turn_id == child_turn.id))
        assert message.role == "system" and message.author_id is None
    await runtime.database.bots.remove_member(actor, bot.id, BotMemberRemove(revision=2, user_id=member.id))
    with pytest.raises((PermissionError, HTTPException)):
        await runtime.database.authorize_scope(context.scope)
    with pytest.raises(HTTPException):
        await runtime.database.session(member, child["session_id"])


async def test_revoked_bot_result_is_retained_as_evidence_without_publication(runtime, actor):
    bot = (await create(runtime, actor)).bot
    turn, prepared = await active_bot(runtime, actor, bot.id)
    await runtime.database.bots.control(actor, bot.id, BotControl(revision=1, action="pause"))
    assert not await runtime.database.save_result(
        prepared.scope, conversation='{"messages":[]}', output="Confirmed outcome.", workspace=None, usage={},
    )
    async with runtime.database.sessions() as db:
        saved = await db.get(Turn, turn.id)
        assert runtime.security.unseal(saved.result) == b"Confirmed outcome."
        assert not saved.result_accepted
        assert not list(await db.scalars(select(Message).where(Message.identity == f"answer:{turn.id}")))
