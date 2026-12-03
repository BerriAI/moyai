"""Private grants use canonical admission; controlled SDK tests are not live E2E."""

import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from pydantic_ai import Agent, Conversation, DeferredToolRequests
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import FunctionModel
from sqlalchemy import select
from test_bot_execution import active_bot, share
from test_bot_peers import grant
from test_bots import create, person
from test_delegated_sessions import finish

from moyai.agent import Authority
from moyai.bot_configuration_dispatch import BotConfigurationDispatch
from moyai.bot_contracts import BotControl
from moyai.bot_execution_models import BotInputReceipt, BotSession, BotTurnAuthority
from moyai.bot_models import BotChange, BotMembership
from moyai.bot_peer_models import BotPeerGrant, BotPrivatePeerPending
from moyai.bot_peer_tools import BotPeerTools
from moyai.bot_private_audience import private_pair
from moyai.bot_private_peers import PENDING, PREFIX, digest
from moyai.bot_slack_models import BotSlackApp, BotSlackPolicy
from moyai.bot_tool_placement import BotToolPlacement
from moyai.contracts import RunScope
from moyai.effects import EffectReceipts
from moyai.models import Effect, Event, Message, Turn, User


async def requested(runtime, actor, *, source=None, target=None):
    source = source or (await create(runtime, actor, "source")).bot
    target = target or (await create(runtime, actor, "target")).bot
    _, prepared = await active_bot(runtime, actor, source.id)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    await runtime.database.bot_peers.private.request(prepared.scope, prepared.scope.root_run_id, UUID(target.id))
    async with runtime.database.sessions() as db:
        event = await db.scalar(select(Event).where(Event.identity == PREFIX + prepared.scope.turn_id))
    return source, target, prepared, event.id


async def record(runtime, event_id):
    async with runtime.database.sessions() as db:
        return runtime.database.bot_peers.private._load(await db.get(Event, event_id))


async def connect(runtime, actor, source, target):
    source = await runtime.database.bots.read(actor, source.id)
    target = await runtime.database.bots.read(actor, target.id)
    return await runtime.database.bot_peers.add(actor, source.id, grant(source, target))


async def test_grant_waits_for_accepted_completion_and_continues_original_human_input(runtime, actor):
    _, target, prepared, event_id = await requested(runtime, actor)
    service = runtime.database.bot_peers.private
    assert await service.apply(event_id) is None
    async with runtime.database.sessions() as db:
        original = runtime.security.unseal((await db.get(BotTurnAuthority, prepared.scope.turn_id)).authority)
        assert list(await db.scalars(select(BotPeerGrant))) == []
        assert list(await db.scalars(select(BotPrivatePeerPending.event_id))) == [event_id]
    await finish(runtime, prepared, "Preparing the connection.")
    following = await service.apply(event_id)
    assert following is not None and await service.apply(event_id) is None
    assert (await record(runtime, event_id)).state == "applied"
    async with runtime.database.sessions() as db:
        assert original == runtime.security.unseal((await db.get(BotTurnAuthority, prepared.scope.turn_id)).authority)
        authority = await runtime.database.bot_execution.saved(db, following)
        receipt = await db.get(BotInputReceipt, authority.input_id)
        assert receipt.source == "peer_connect" and receipt.parent_turn_id == prepared.scope.turn_id
        assert following.connector_budget_root == prepared.scope.turn_id
        assert len(authority.peers) == 1
        assert (await db.get(BotPeerGrant, authority.peers[0].id)).target_bot_id == target.id
        assert await db.get(BotMembership, (target.id, actor.id)) is None
        message = await db.scalar(select(Message).where(Message.identity == "user:" + following.id))
        assert message.role == "system" and message.author_id is None
        assert list(await db.scalars(select(BotPrivatePeerPending))) == []
        audits = list(await db.scalars(select(BotChange).where(BotChange.action == "grant_peer_access")))
        detail = json.loads(runtime.security.unseal(audits[0].detail))
        assert detail["audience_policy"] == "private-creator-v1" and detail["acknowledge_audience"] is False
        with pytest.raises(PermissionError):
            await runtime.database.authorize_scope(prepared.scope, db=db)
    assert (await runtime.database.claim_next()).id == following.id
    continuation = await runtime.admission.prepare(following.id)
    async with runtime.database.sessions() as db:
        assert await runtime.database.human_origin(db, continuation.scope) == prepared.scope.turn_id


async def test_private_intent_expiry_is_rechecked_after_source_fence(runtime, actor, monkeypatch):
    from moyai import bot_private_peers

    _, _, prepared, event_id = await requested(runtime, actor)
    await finish(runtime, prepared, "Ready.")
    expiry = datetime.fromisoformat((await record(runtime, event_id)).expires_at)
    clock = [expiry - timedelta(seconds=1)]

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock[0]

    fence = bot_private_peers.source_fence

    async def waited(*args):
        await fence(*args)
        clock[0] = expiry

    monkeypatch.setattr(bot_private_peers, "datetime", Clock)
    monkeypatch.setattr(bot_private_peers, "source_fence", waited)
    assert await runtime.database.bot_peers.private.apply(event_id) is None
    assert (await record(runtime, event_id)).state == "stale"
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotPeerGrant)))
        assert await db.get(BotPrivatePeerPending, event_id) is None
        assert not list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "peer_connect")))


async def test_private_graph_cycles_stay_private_but_shared_ancestor_blocks_automatic_access(runtime, actor):
    source, target, upstream = [(await create(runtime, actor, name)).bot for name in ("source", "target", "upstream")]
    await connect(runtime, actor, upstream, target)
    await connect(runtime, actor, target, upstream)
    async with runtime.database.sessions.begin() as db:
        proof = await private_pair(db, actor.id, source.id, target.id)
        assert proof.target.id == target.id
    await share(runtime, actor, await runtime.database.bots.read(actor, upstream.id), await person(runtime))
    async with runtime.database.sessions.begin() as db:
        with pytest.raises(HTTPException, match="private bots"):
            await private_pair(db, actor.id, source.id, target.id)


@pytest.mark.parametrize("channels,policy,private", [
    ("[]", None, True), ("[]", "people_with_access", True),
    ('["C123"]', "people_with_access", False), ("[]", "anyone", False), ("[]", "unknown", False),
])
async def test_slack_readers_and_sender_policy_are_part_of_privacy(runtime, actor, channels, policy, private):
    source, target = [(await create(runtime, actor, name)).bot for name in ("source", "target")]
    async with runtime.database.sessions.begin() as db:
        db.add(BotSlackApp(
            bot_id=target.id, app_id="A123", client_id="client", credentials="test",
            installation="installed-test", channels=channels,
        ))
        if policy is not None:
            db.add(BotSlackPolicy(bot_id=target.id, sender_policy=policy))
    async with runtime.database.sessions.begin() as db:
        if private:
            assert (await private_pair(db, actor.id, source.id, target.id)).target.id == target.id
        else:
            with pytest.raises(HTTPException, match="private bots"):
                await private_pair(db, actor.id, source.id, target.id)


async def test_private_discovery_never_lists_foreign_shared_or_already_connected_targets(runtime, actor):
    source, good, shared, existing = [(await create(runtime, actor, name)).bot
                                     for name in ("source", "good", "shared", "existing")]
    outsider = await person(runtime)
    foreign = (await create(runtime, outsider, "foreign")).bot
    await share(runtime, actor, shared, outsider)
    await connect(runtime, actor, source, existing)
    _, prepared = await active_bot(runtime, actor, source.id)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    service = runtime.database.bot_peers.private
    choices = await service.choices(prepared.scope, prepared.scope.root_run_id)
    assert {item.id for item in choices.items} == {good.id}
    for target in (UUID(foreign.id), uuid4()):
        with pytest.raises(HTTPException, match="private bots"):
            await service.request(prepared.scope, prepared.scope.root_run_id, target)


@pytest.mark.parametrize("changed", ["stop", "restart", "share", "identity", "expiry", "failed"])
async def test_changed_source_never_grants_or_resumes(runtime, actor, changed):
    source, _, prepared, event_id = await requested(runtime, actor)
    await finish(runtime, prepared, "Preparing.")
    if changed == "stop":
        await runtime.database.stop(actor, prepared.scope.session_id)
    elif changed == "restart":
        await runtime.database.bots.control(actor, source.id, BotControl(revision=source.revision, action="restart"))
    elif changed == "share":
        await share(runtime, actor, source, await person(runtime))
    else:
        async with runtime.database.sessions.begin() as db:
            if changed == "identity":
                (await db.get(User, actor.id)).auth_version += 1
            elif changed == "failed":
                (await db.get(Turn, prepared.scope.turn_id)).status = "failed"
            else:
                event = await db.get(Event, event_id)
                value = runtime.database.bot_peers.private._load(event)
                value.expires_at = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
                runtime.database.bot_peers.private._save(event, value)
    assert await runtime.database.bot_peers.private.apply(event_id) is None
    assert (await record(runtime, event_id)).state == "stale"
    async with runtime.database.sessions() as db:
        assert list(await db.scalars(select(BotPeerGrant))) == []
        assert len(list(await db.scalars(select(Turn)))) == 1
        assert list(await db.scalars(select(BotPrivatePeerPending))) == []


async def test_target_work_must_finish_before_its_authority_can_change(runtime, actor):
    _, target, prepared, event_id = await requested(runtime, actor)
    await finish(runtime, prepared, "Preparing.")
    _, busy = await active_bot(runtime, actor, target.id, "busy")
    assert await runtime.database.bot_peers.private.apply(event_id) is None
    assert (await record(runtime, event_id)).state == "pending"
    await finish(runtime, busy, "Existing work is done.")
    assert await runtime.database.bot_peers.private.apply(event_id) is not None


async def test_grant_input_and_transition_roll_back_together(runtime, actor, monkeypatch):
    _, _, prepared, event_id = await requested(runtime, actor)
    await finish(runtime, prepared, "Preparing.")
    service = runtime.database.bot_peers.private
    original = service._save

    def crash(event, value):
        if value.state == "applied":
            raise RuntimeError("Injected before commit")
        return original(event, value)

    with monkeypatch.context() as patch:
        patch.setattr(service, "_save", crash)
        with pytest.raises(RuntimeError, match="Injected"):
            await service.apply(event_id)
    assert (await record(runtime, event_id)).state == "pending"
    async with runtime.database.sessions() as db:
        assert list(await db.scalars(select(BotPeerGrant))) == []
        assert len(list(await db.scalars(select(BotInputReceipt)))) == 1
        assert len(list(await db.scalars(select(Turn)))) == 1
        assert list(await db.scalars(select(BotPrivatePeerPending.event_id))) == [event_id]
    assert await service.apply(event_id) is not None


async def test_unresolved_effect_blocks_connection_even_after_turn_settlement(runtime, actor):
    _, _, prepared, event_id = await requested(runtime, actor)
    await finish(runtime, prepared, "Preparing.")
    async with runtime.database.sessions.begin() as db:
        db.add(Effect(
            id="unresolved", session_id=prepared.scope.session_id, turn_id=prepared.scope.turn_id,
            actor_id=actor.id, tool_name="provider_write", arguments=runtime.security.seal("{}"),
            fingerprint="effect-fingerprint", state="pending", reconciliation_required=True,
        ))
    service = runtime.database.bot_peers.private
    assert await service.apply(event_id) is None
    assert (await record(runtime, event_id)).state == "pending"
    async with runtime.database.sessions.begin() as db:
        (await db.get(Effect, "unresolved")).state = "completed"
    assert await service.apply(event_id) is not None


async def test_connection_sequence_inherits_one_bounded_human_input(runtime, actor, monkeypatch):
    import moyai.bot_private_peers as module

    monkeypatch.setattr(module, "MAX_PER_INPUT", 2)
    _, target, prepared, event_id = await requested(runtime, actor)
    service = runtime.database.bot_peers.private
    assert "Waiting" in await service.request(prepared.scope, prepared.scope.root_run_id, UUID(target.id))
    with pytest.raises(HTTPException, match="different private connection"):
        await service.request(prepared.scope, prepared.scope.root_run_id, UUID((await create(runtime, actor, "extra")).bot.id))
    original_turn = prepared.scope.turn_id
    await finish(runtime, prepared, "Preparing.")
    following = await service.apply(event_id)
    assert (await runtime.database.claim_next()).id == following.id
    second = await runtime.admission.prepare(following.id)
    second.scope.bot_clarifications = second.scope.bot_coordinator_events = True
    another = (await create(runtime, actor, "another")).bot
    await service.request(second.scope, second.scope.root_run_id, UUID(another.id))
    async with runtime.database.sessions() as db:
        second_event = await db.scalar(select(Event).where(Event.identity == PREFIX + following.id))
    await finish(runtime, second, "Preparing another.")
    last = await service.apply(second_event.id)
    assert (await runtime.database.claim_next()).id == last.id
    third = await runtime.admission.prepare(last.id)
    third.scope.bot_clarifications = third.scope.bot_coordinator_events = True
    async with runtime.database.sessions() as db:
        assert await runtime.database.human_origin(db, third.scope) == original_turn
    with pytest.raises(HTTPException, match="connection limit"):
        await service.request(third.scope, third.scope.root_run_id, UUID((await create(runtime, actor, "last")).bot.id))
    assert last.connector_budget_root == original_turn


@pytest.mark.parametrize("field", ["instructions", "authority", "root", "fingerprint", "parent"])
async def test_continuation_cannot_replace_its_authority_or_original_lineage(runtime, actor, field):
    _, _, prepared, event_id = await requested(runtime, actor)
    await finish(runtime, prepared, "Preparing.")
    following = await runtime.database.bot_peers.private.apply(event_id)
    async with runtime.database.sessions.begin() as db:
        binding = await db.get(BotTurnAuthority, following.id)
        receipt = await db.get(BotInputReceipt, binding.input_id)
        if field == "instructions":
            binding.instructions = runtime.security.seal("changed")
        elif field == "authority":
            authority = json.loads(runtime.security.unseal(binding.authority))
            authority["settings_revision"] += 1
            binding.authority = runtime.security.seal(json.dumps(authority))
        elif field == "root":
            (await db.get(Turn, following.id)).connector_budget_root = following.id
        elif field == "fingerprint":
            receipt.fingerprint = "different"
        else:
            receipt.parent_turn_id = following.id
    async with runtime.database.sessions() as db:
        with pytest.raises(PermissionError):
            await runtime.database.bot_execution.saved(db, await db.get(Turn, following.id))


async def test_historical_transition_digest_uses_committed_bytes_before_optional_authority_fields(runtime, actor):
    _, _, prepared, event_id = await requested(runtime, actor)
    await finish(runtime, prepared, "Preparing.")
    service = runtime.database.bot_peers.private
    following = await service.apply(event_id)
    async with runtime.database.sessions.begin() as db:
        binding = await db.get(BotTurnAuthority, following.id)
        old = json.loads(runtime.security.unseal(binding.authority))
        old.pop("secrets")
        old_bytes = json.dumps(old).encode()
        binding.authority = runtime.security.seal(old_bytes)
        event = await db.get(Event, event_id)
        value = service._load(event)
        value.result.authority_digest = digest(old_bytes)
        service._save(event, value)
    async with runtime.database.sessions() as db:
        authority = await runtime.database.bot_execution.saved(db, following)
        assert authority.secrets == []
        receipt = await db.get(BotInputReceipt, authority.input_id)
        link = await db.get(BotSession, following.session_id)
        with pytest.raises(PermissionError, match="saved authority"):
            await service.saved(db, following, replace(authority, settings_revision=999), receipt, link)


async def test_dispatcher_preserves_failed_intent_and_visits_other_bots(runtime, actor, monkeypatch):
    _, _, first, first_event = await requested(runtime, actor)
    await finish(runtime, first, "Preparing.")
    second_source, second_target = [(await create(runtime, actor, name)).bot for name in ("second", "second-target")]
    _, _, second, second_event = await requested(runtime, actor, source=second_source, target=second_target)
    await finish(runtime, second, "Preparing.")
    service = runtime.database.bot_peers.private
    original = service.apply

    async def unavailable(event_id):
        if event_id == first_event:
            raise HTTPException(503, "Temporary authority outage")
        return await original(event_id)

    with monkeypatch.context() as patch:
        patch.setattr(service, "apply", unavailable)
        await BotConfigurationDispatch().dispatch(runtime.database)
    assert (await record(runtime, first_event)).state == "pending"
    assert (await record(runtime, second_event)).state == "applied"
    assert await service.apply(first_event) is not None


async def test_real_sdk_output_function_records_intent_and_ends_without_granting(runtime, actor):
    source, target = [(await create(runtime, actor, name)).bot for name in ("source", "target")]
    _, prepared = await active_bot(runtime, actor, source.id)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    capability = BotPeerTools(runtime.database)
    calls = 0

    def respond(_messages, info):
        nonlocal calls
        calls += 1
        assert "bot_peer_connect_private" in {tool.name for tool in info.output_tools}
        assert "bot_peer_private_choices" in {tool.name for tool in info.function_tools}
        return ModelResponse(parts=[ToolCallPart("bot_peer_connect_private", {"target_bot_id": target.id}, tool_call_id="connect")])

    agent = Agent(
        FunctionModel(respond), deps_type=RunScope, output_type=[str, DeferredToolRequests, capability.private_output],
        capabilities=[Authority(runtime.database), BotToolPlacement(), EffectReceipts(runtime.database), capability],
    )
    result = await agent.run(
        prepared.prompt, deps=prepared.scope, run_id=prepared.scope.root_run_id,
        conversation=Conversation(conversation_id=prepared.scope.conversation_id),
    )
    assert isinstance(result.output, str) and "No connection has been granted yet" in result.output
    assert calls == 1
    async with runtime.database.sessions() as db:
        assert list(await db.scalars(select(BotPeerGrant))) == []
        assert list(await db.scalars(select(Effect))) == []
        assert await db.scalar(select(Event.id).where(Event.kind == PENDING)) is not None


@pytest.mark.parametrize("change", ["legacy", "child", "goal", "session_role", "shared"])
async def test_sdk_hides_automatic_output_and_domain_rejects_ineligible_sources(runtime, actor, change):
    source, target = [(await create(runtime, actor, name)).bot for name in ("source", "target")]
    if change == "shared":
        await share(runtime, actor, source, await person(runtime))
    _, prepared = await active_bot(runtime, actor, source.id)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    scope = prepared.scope
    if change == "legacy":
        scope = replace(scope, bot_clarifications=False)
    elif change == "child":
        scope = replace(scope, delegation_depth=1)
    elif change == "goal":
        scope = replace(scope, goal_generation=1)
    elif change == "session_role":
        async with runtime.database.sessions.begin() as db:
            (await db.get(BotSession, scope.session_id)).role = "child"
    capability = BotPeerTools(runtime.database)

    def respond(_messages, info):
        assert "bot_peer_connect_private" not in {tool.name for tool in info.output_tools}
        assert "bot_peer_private_choices" not in {tool.name for tool in info.function_tools}
        return ModelResponse(parts=[TextPart("No automatic grant.")])

    agent = Agent(FunctionModel(respond), deps_type=RunScope, output_type=[str, capability.private_output], capabilities=[capability])
    assert (await agent.run("Continue", deps=scope, run_id=scope.root_run_id)).output == "No automatic grant."
    with pytest.raises((HTTPException, PermissionError)):
        await runtime.database.bot_peers.private.request(scope, scope.root_run_id, UUID(target.id))
