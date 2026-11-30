"""Model defaults use normal admission, immutable receipts and SDK histories."""

import json

import pytest
from fastapi import HTTPException
from pydantic_ai import Conversation, ConversationTypeAdapter
from pydantic_ai.messages import ModelResponse, TextPart
from sqlalchemy import select
from test_bot_execution import active_bot, authorize
from test_bots import create, person
from test_delegated_sessions import finish

from moyai.bot_contracts import BotMemberEdit, BotModelsEdit, BotPermissions
from moyai.bot_execution import AUTHORITY
from moyai.bot_execution_models import BotInputReceipt, BotSession, BotTurnAuthority
from moyai.bot_models import BotChange
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.models import Session, Turn


async def configure(runtime, actor, bot_id, coordinator="test", child="child"):
    runtime.settings.model_catalog = "coordinator,child"
    current = await runtime.database.bots.models(actor, bot_id)
    return await runtime.database.bots.set_models(actor, bot_id, BotModelsEdit(
        revision=current.revision, coordinator_model=coordinator, child_model=child,
    ))


async def test_model_defaults_validate_catalog_record_author_and_reject_stale_writes(runtime, actor):
    bot = (await create(runtime, actor)).bot
    before = await runtime.database.bots.models(actor, bot.id)
    assert before.coordinator_model == "test" and before.child_model is None
    configured = await configure(runtime, actor, bot.id, "coordinator")
    assert configured.revision == 2 and configured.child_model == "child"
    assert configured.available_models == ["test", "coordinator", "child"]
    with pytest.raises(HTTPException) as stale:
        await runtime.database.bots.set_models(actor, bot.id, BotModelsEdit(
            revision=1, coordinator_model="test", child_model=None,
        ))
    assert stale.value.status_code == 409
    for coordinator, child in [("unconfigured", None), ("test", "unconfigured"), ("test", "")]:
        with pytest.raises(HTTPException) as invalid:
            await runtime.database.bots.set_models(actor, bot.id, BotModelsEdit(
                revision=2, coordinator_model=coordinator, child_model=child,
            ))
        assert invalid.value.status_code == 422
    assert await runtime.database.bots.models(actor, bot.id) == configured
    async with runtime.database.sessions() as db:
        change = await db.get(BotChange, (bot.id, 2))
        assert change.actor_id == actor.id and change.action == "models"
        assert json.loads(runtime.security.unseal(change.detail))["child_model"] == "child"


@pytest.mark.parametrize("permission", ["use", "configure", "share", None])
async def test_model_configuration_does_not_imply_use_or_sharing(runtime, actor, permission):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    if permission:
        await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
            revision=1, username=member.username,
            permissions=BotPermissions.model_validate({f"can_{permission}": True}), acknowledge_history=True,
        ))
    if permission == "configure":
        assert (await configure(runtime, member, bot.id)).child_model == "child"
        with pytest.raises(HTTPException) as denied:
            await runtime.database.bot_execution.open(member, bot.id)
        assert denied.value.status_code == 403
    else:
        for operation in (
            runtime.database.bots.models(member, bot.id),
            runtime.database.bots.set_models(member, bot.id, BotModelsEdit(
                revision=2, coordinator_model="test", child_model=None,
            )),
        ):
            with pytest.raises(HTTPException) as denied:
                await operation
            assert denied.value.status_code == (403 if permission else 404)


async def test_accepted_work_freezes_models_and_retries_keep_original_receipt(runtime, actor):
    bot = (await create(runtime, actor)).bot
    await configure(runtime, actor, bot.id)
    body = NewMessage(prompt="Task", request_key="accepted")
    first = await runtime.database.bot_execution.submit(actor, bot.id, body)
    await configure(runtime, actor, bot.id, "coordinator", None)
    assert (await runtime.database.bot_execution.submit(actor, bot.id, body)).id == first.id
    second = await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(prompt="Next", request_key="next"))
    assert first.model == "test" and second.model == "coordinator"
    first_authority, _ = await authorize(runtime, first)
    second_authority, _ = await authorize(runtime, second)
    assert first_authority.child_model == "child" and second_authority.child_model == "coordinator"
    assert first_authority.settings_revision < second_authority.settings_revision
    assert first_authority.authority_revision == second_authority.authority_revision


async def test_child_uses_captured_default_and_preserves_history_and_followup_model(runtime, actor):
    bot = (await create(runtime, actor)).bot
    await configure(runtime, actor, bot.id)
    _, prepared = await active_bot(runtime, actor, bot.id)
    await configure(runtime, actor, bot.id, "coordinator", None)
    service = DelegationService(runtime.database)
    child = await service.start(prepared.scope, "child", "Check assignment", messages=[
        ModelResponse(parts=[TextPart("Original bounded context.")]),
    ])
    child_turn = await runtime.database.claim_next()
    context = await runtime.admission.prepare(child_turn.id)
    assert child_turn.model == context.scope.model == "child"
    history = ConversationTypeAdapter.validate_json(context.conversation)
    assert history.conversation_id == context.scope.conversation_id
    assert "Original bounded context." in context.conversation
    assert context.scope.memory_namespace == prepared.scope.memory_namespace
    assert await service.start(prepared.scope, "child", "Check assignment", messages=[
        ModelResponse(parts=[TextPart("Original bounded context.")]),
    ]) == child
    await finish(runtime, context, "Child completed.")
    follow = await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(
        prompt="Explain result", request_key="follow",
    ), session_id=child["session_id"])
    assert follow.model == "child"  # existing children do not switch to coordinator
    authority, _ = await authorize(runtime, follow)
    assert authority.child_model == "coordinator"  # a new request captures the new spawning default


async def test_model_change_preserves_same_grant_history_and_memory(runtime, actor):
    bot = (await create(runtime, actor)).bot
    first, prepared = await active_bot(runtime, actor, bot.id)
    conversation = ConversationTypeAdapter.dump_json(Conversation(
        messages=[ModelResponse(parts=[TextPart("The release codename is Comet.")])],
        conversation_id=prepared.scope.conversation_id,
    )).decode()
    assert await runtime.database.save_result(
        prepared.scope, conversation=conversation, output="Comet", workspace=None, usage={},
    )
    await runtime.database.settle(first.id)
    await configure(runtime, actor, bot.id, "coordinator")
    _, changed = await active_bot(runtime, actor, bot.id, key="changed")
    assert changed.scope.model == "coordinator"
    assert "The release codename is Comet." in changed.conversation
    assert ConversationTypeAdapter.validate_json(changed.conversation).conversation_id == changed.scope.conversation_id
    assert changed.scope.memory_namespace == prepared.scope.memory_namespace


async def test_approval_continuation_keeps_original_models(runtime, actor):
    bot = (await create(runtime, actor)).bot
    await configure(runtime, actor, bot.id)
    first, prepared = await active_bot(runtime, actor, bot.id)
    assert await runtime.database.save_result(
        prepared.scope, conversation='{"messages":[]}', output="", workspace=None, usage={}, deferred=True,
    )
    await configure(runtime, actor, bot.id, "coordinator", None)
    resumed = await runtime.database.resume(actor, first.session_id, first.id, "answer", {"calls": {}})
    assert resumed.model == first.model == "test"
    authority, _ = await authorize(runtime, resumed)
    assert authority.child_model == "child" and authority.settings_revision == prepared.scope.bot.settings_revision


async def test_removed_child_model_fails_without_partial_child_or_receipt(runtime, actor):
    bot = (await create(runtime, actor)).bot
    await configure(runtime, actor, bot.id)
    _, prepared = await active_bot(runtime, actor, bot.id)
    runtime.settings.model_catalog = ""
    with pytest.raises(HTTPException) as unavailable:
        await DelegationService(runtime.database).start(prepared.scope, "child", "Task")
    assert unavailable.value.status_code == 422
    async with runtime.database.sessions() as db:
        for table in (Session, BotSession, Turn, BotInputReceipt):
            assert len(list(await db.scalars(select(table)))) == 1


async def test_pre_settings_receipts_still_inherit_the_original_parent_model(runtime, actor):
    bot = (await create(runtime, actor)).bot
    first, prepared = await active_bot(runtime, actor, bot.id)
    async with runtime.database.sessions.begin() as db:
        row = await db.get(BotTurnAuthority, first.id)
        old = json.loads(runtime.security.unseal(row.authority))
        del old["child_model"]
        row.authority = runtime.security.seal(json.dumps(old))
    original, _ = await authorize(runtime, first)
    assert AUTHORITY.validate_json(json.dumps(old)).child_model is None
    from dataclasses import replace
    child = await DelegationService(runtime.database).start(
        replace(prepared.scope, bot=original), "legacy", "Task",
    )
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, child["session_id"])).model == first.model
