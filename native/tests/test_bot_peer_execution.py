"""Peer work uses native admission without granting the requester direct access."""

import hashlib
import json
from itertools import pairwise
from types import SimpleNamespace
from uuid import UUID

import pytest
from fastapi import HTTPException
from sqlalchemy import event, select
from sqlalchemy.dialects import postgresql
from test_bot_execution import active_bot, authorize, share
from test_bot_peers import grant
from test_bot_resources import access, connection
from test_bots import create, person
from test_delegated_sessions import finish

from moyai.bot_clarifications import PENDING, BotClarifications
from moyai.bot_contracts import BotControl, BotMemberRemove
from moyai.bot_execution_models import BotInputReceipt
from moyai.bot_models import Bot
from moyai.bot_peer_contracts import BotPeerInput
from moyai.bot_peer_execution import BotPeerExecution
from moyai.models import Message, Turn, User


async def pair(runtime, actor, *, reverse=False, resources=False):
    bots, peers = runtime.database.bots, runtime.database.bot_peers
    source, target = (await create(runtime, actor, "Source")).bot, (await create(runtime, actor, "Target")).bot
    member = await person(runtime)
    await share(runtime, actor, source, member)
    if resources:
        account = await connection(runtime, actor)
        await runtime.database.bot_resources.add(actor, target.id, access(account))
    source, target = await bots.read(actor, source.id), await bots.read(actor, target.id)
    added = await peers.add(actor, source.id, grant(source, target))
    if reverse:
        source, target = await bots.read(actor, source.id), await bots.read(actor, target.id)
        await peers.add(actor, target.id, grant(target, source))
    turn, prepared = await active_bot(runtime, member, source.id)
    return source, target, member, added, turn, prepared


async def test_peer_admission_keeps_requester_target_payer_and_resources_separate(runtime, actor):
    source, target, member, _, _, prepared = await pair(runtime, actor, resources=True)
    service = BotPeerExecution(runtime.database)
    submitted = await service.send(prepared.scope, "peer-message", BotPeerInput(
        target_bot_id=target.id, message="Check the release.",
    ))
    turn = await runtime.database.claim_next()
    assert turn.id == submitted.turn_id
    target_context = await runtime.admission.prepare(turn.id)
    assert target_context.scope.actor_id == member.id
    assert target_context.scope.payer_id == actor.id
    assert target_context.scope.bot.bot_id == target.id
    assert target_context.scope.bot.peer.path == [source.id, target.id]
    assert len(target_context.scope.grants) == 1 and prepared.scope.grants == []
    await runtime.database.authorize_scope(target_context.scope)
    for operation in (
        runtime.database.bots.read(member, target.id),
        runtime.database.session(member, submitted.session_id),
        runtime.database.messages(member, submitted.session_id),
    ):
        with pytest.raises(HTTPException) as hidden:
            await operation
        assert hidden.value.status_code == 404
    page = await service.read(prepared.scope, target.id, submitted.session_id)
    assert "Check the release." in page.messages[0].content
    messages = await runtime.database.messages(actor, submitted.session_id)
    assert messages[0]["source"] == "bot"
    assert messages[0]["author_name"] == f"{source.name} · requested by {member.display_name}"
    async with runtime.database.sessions() as db:
        original = await db.scalar(select(Message).where(Message.turn_id == turn.id))
        assert original.author_id == member.id


@pytest.mark.parametrize("change", ["message", "target"])
async def test_sdk_call_identity_cannot_admit_another_input(runtime, actor, change):
    bots, peers = runtime.database.bots, runtime.database.bot_peers
    source, target = (await create(runtime, actor, "Source")).bot, (await create(runtime, actor, "Target")).bot
    other = (await create(runtime, actor, "Other")).bot
    await peers.add(actor, source.id, grant(source, target))
    await peers.add(actor, source.id, grant(await bots.read(actor, source.id), other))
    _, prepared = await active_bot(runtime, actor, source.id)
    service = BotPeerExecution(runtime.database)
    body = BotPeerInput(target_bot_id=target.id, message="Original assignment.")
    first = await service.send(prepared.scope, "same-call", body)
    assert await service.send(prepared.scope, "same-call", body) == first
    altered = body.model_copy(update={"message": "Changed assignment."} if change == "message"
                              else {"target_bot_id": UUID(other.id)})
    with pytest.raises(HTTPException) as conflict:
        await service.send(prepared.scope, "same-call", altered)
    assert conflict.value.status_code == 409
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "peer")))) == 1


async def test_send_takes_actor_write_fence_before_bot_locks(runtime, actor):
    """SQLite executes the path; PostgreSQL compilation exposes row-lock order."""
    _, target, _, _, _, prepared = await pair(runtime, actor)
    statements = []

    def capture(_conn, clause, *_args):
        statements.append(str(clause.compile(dialect=postgresql.dialect())))

    engine = runtime.database.engine.sync_engine
    event.listen(engine, "before_execute", capture)
    try:
        await BotPeerExecution(runtime.database).send(
            prepared.scope, "ordered-locks", BotPeerInput(target_bot_id=target.id, message="Check."),
        )
    finally:
        event.remove(engine, "before_execute", capture)
    actor_write = next(i for i, sql in enumerate(statements) if sql.startswith(f"UPDATE {User.__tablename__} SET"))
    bot_lock = next(i for i, sql in enumerate(statements) if f"FROM {Bot.__tablename__} " in sql and "FOR UPDATE" in sql)
    assert actor_write < bot_lock
    assert not any(f"FROM {User.__tablename__} " in sql and "FOR SHARE" in sql for sql in statements[:actor_write])


@pytest.mark.parametrize("change", ["source_stop", "membership", "grant", "regrant", "archive_source", "archive_target"])
async def test_revocation_fences_queued_target_work(runtime, actor, change):
    bots, peers = runtime.database.bots, runtime.database.bot_peers
    source, target, member, added, parent, prepared = await pair(runtime, actor)
    service = BotPeerExecution(runtime.database)
    submitted = await service.send(prepared.scope, "peer", BotPeerInput(target_bot_id=target.id, message="Task."))
    async with runtime.database.sessions() as db:
        pending = await db.get(Turn, submitted.turn_id)
    assert await authorize(runtime, pending)
    if change == "source_stop":
        await runtime.database.stop(member, parent.session_id)
    elif change == "membership":
        source = await bots.read(actor, source.id)
        await bots.remove_member(actor, source.id, BotMemberRemove(revision=source.revision, user_id=member.id))
    elif change in {"grant", "regrant"}:
        await peers.revoke(actor, source.id, added.id, added.revision)
        if change == "regrant":
            await peers.add(actor, source.id, grant(
                await bots.read(actor, source.id), await bots.read(actor, target.id),
            ))
    else:
        chosen = await bots.read(actor, source.id if change == "archive_source" else target.id)
        await bots.control(actor, chosen.id, BotControl(revision=chosen.revision, action="archive"))
    with pytest.raises((HTTPException, PermissionError)):
        await authorize(runtime, pending)
    with pytest.raises((HTTPException, PermissionError)):
        await service.read(prepared.scope, target.id, submitted.session_id)


async def test_causal_peer_loop_is_rejected(runtime, actor):
    source, target, _, _, _, prepared = await pair(runtime, actor, reverse=True)
    service = BotPeerExecution(runtime.database)
    submitted = await service.send(prepared.scope, "forward", BotPeerInput(target_bot_id=target.id, message="Task."))
    assert (await runtime.database.claim_next()).id == submitted.turn_id
    second = await runtime.admission.prepare(submitted.turn_id)
    with pytest.raises(HTTPException) as loop:
        await service.send(second.scope, "back", BotPeerInput(target_bot_id=source.id, message="Again."))
    assert loop.value.status_code == 409
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "peer")))) == 1


async def test_peer_removal_changes_saved_context_namespace(runtime, actor):
    from moyai.bot_authority import bot_grants_key

    _, _, _, added, _, prepared = await pair(runtime, actor)
    assert prepared.scope.grants_key != bot_grants_key([], [])
    assert bot_grants_key([], []) == hashlib.sha256(json.dumps([[], []]).encode()).hexdigest()
    await runtime.database.bot_peers.revoke(actor, prepared.scope.bot.bot_id, added.id, added.revision)
    with pytest.raises((HTTPException, PermissionError)):
        await runtime.database.authorize_scope(prepared.scope)


async def test_peer_target_can_delegate_without_granting_direct_child_access(runtime, actor):
    from moyai.delegation import DelegationService

    _, target, member, added, _, prepared = await pair(runtime, actor)
    service = BotPeerExecution(runtime.database)
    submitted = await service.send(prepared.scope, "peer", BotPeerInput(target_bot_id=target.id, message="Task."))
    assert (await runtime.database.claim_next()).id == submitted.turn_id
    target_context = await runtime.admission.prepare(submitted.turn_id)
    child = await DelegationService(runtime.database).start(target_context.scope, "child", "Bounded assignment.")
    child_turn = await runtime.database.claim_next()
    child_context = await runtime.admission.prepare(child_turn.id)
    assert child_context.scope.bot.peer == target_context.scope.bot.peer
    assert child_context.scope.payer_id == actor.id
    assert child_context.scope.actor_id == member.id
    await runtime.database.authorize_scope(child_context.scope)
    assert (await service.read(prepared.scope, target.id, child["session_id"])).messages
    with pytest.raises(HTTPException) as hidden:
        await runtime.database.session(member, child["session_id"])
    assert hidden.value.status_code == 404
    await runtime.database.bot_peers.revoke(actor, target.id, added.id, added.revision)
    with pytest.raises((HTTPException, PermissionError)):
        await runtime.database.authorize_scope(child_context.scope)


async def test_peer_context_and_human_memory_library_use_the_same_namespace(runtime, actor):
    from moyai.bot_memory import BotMemoryStore
    from moyai.bot_memory_library import BotMemoryLibrary

    source, _, _, added, _, prepared = await pair(runtime, actor)
    store = BotMemoryStore(runtime.database, runtime.stores.memory, prepared.scope)
    await store.write(store.prefix + "PEERS.md", "Read through the peer grant.", expected_version=None)
    library = BotMemoryLibrary(runtime.database, runtime.stores)
    listing = await library.listing(actor, source.id)
    assert listing.paths == ["PEERS.md"]
    assert (await library.read(actor, source.id, "PEERS.md", listing.scope_id)).content
    await runtime.database.bot_peers.revoke(actor, source.id, added.id, added.revision)
    assert await library.listing(actor, source.id) == listing
    assert (await library.read(actor, source.id, "PEERS.md", listing.scope_id)).content
    with pytest.raises(PermissionError):
        await store.read(store.prefix + "PEERS.md", max_chars=100)


async def test_result_follows_approval_continuations_but_not_later_human_work(runtime, actor):
    _, target, member, _, _, prepared = await pair(runtime, actor)
    await share(runtime, actor, await runtime.database.bots.read(actor, target.id), member)
    service = BotPeerExecution(runtime.database)
    submitted = await service.send(prepared.scope, "peer", BotPeerInput(target_bot_id=target.id, message="Task."))
    assert (await runtime.database.claim_next()).id == submitted.turn_id
    target_context = await runtime.admission.prepare(submitted.turn_id)
    assert await runtime.database.save_result(
        target_context.scope, conversation='{"messages":[]}', output="", workspace=None, usage={}, deferred=True,
    )
    assert (await service.result(prepared.scope, target.id, submitted.turn_id)).status == "waiting"
    resumed = await runtime.database.resume(member, submitted.session_id, submitted.turn_id, "answer", {"calls": {}})
    assert (await runtime.database.claim_next()).id == resumed.id
    continuation = await runtime.admission.prepare(resumed.id)
    await finish(runtime, continuation, "The approved original result.")
    report = await service.result(prepared.scope, target.id, submitted.turn_id)
    assert report.status == "completed" and report.output == "The approved original result."
    assert report.turn_id == submitted.turn_id
    _, later = await active_bot(runtime, actor, target.id, key="unrelated-human")
    await finish(runtime, later, "An unrelated later result.")
    assert await service.result(prepared.scope, target.id, submitted.turn_id) == report


async def answered_peer_result(runtime, actor, *, approval=False):
    from test_bot_peer_responses import reply, wait_for_human, waiting_peer

    from moyai.bot_peer_responses import BotPeerResponses

    source, target, member, added, parent, prepared, sent, _ = await waiting_peer(runtime, actor, detached=True)
    responses = BotPeerResponses(runtime.database)
    first = await responses.answer(member, parent.session_id, reply(sent.turn_id))
    assert (await runtime.database.claim_next()).id == first.id
    context = await runtime.admission.prepare(first.id)
    await wait_for_human(runtime, context, detached=not approval, approval=approval)
    last = await responses.answer(member, parent.session_id, reply(
        first.id, key="second-answer", approval=True if approval else None,
    ))
    assert (await runtime.database.claim_next()).id == last.id
    await finish(runtime, await runtime.admission.prepare(last.id), "The linked original result.")
    return SimpleNamespace(
        source=source, target=target, member=member, grant=added, parent=parent,
        scope=prepared.scope, prepared=prepared, sent=sent, first=first, last=last,
        execution=BotPeerExecution(runtime.database),
    )


@pytest.mark.parametrize("approval", [False, True])
async def test_result_follows_verified_answers_and_mixed_decisions_not_unrelated_work(runtime, actor, approval):
    state = await answered_peer_result(runtime, actor, approval=approval)
    report = await state.execution.result(state.scope, state.target.id, state.sent.turn_id)
    assert report.status == "completed" and report.output == "The linked original result."
    assert report.turn_id == state.sent.turn_id and report.session_id == state.sent.session_id
    assert state.last.connector_budget_root == state.parent.id
    with pytest.raises(HTTPException) as hidden:
        await runtime.database.session(state.member, state.sent.session_id)
    assert hidden.value.status_code == 404
    later, context = await active_bot(runtime, actor, state.target.id, key="unrelated-human")
    await finish(runtime, context, "An unrelated result must stay unrelated.")
    assert await state.execution.result(state.scope, state.target.id, state.sent.turn_id) == report
    with pytest.raises(HTTPException) as unrelated:
        await state.execution.result(state.scope, state.target.id, later.id)
    assert unrelated.value.status_code == 404
    await finish(runtime, state.prepared, "Original source finished.")
    _, other = await active_bot(runtime, state.member, state.source.id, key="another-source-task")
    with pytest.raises(HTTPException) as wrong_source:
        await state.execution.result(other.scope, state.target.id, state.sent.turn_id)
    assert wrong_source.value.status_code == 404


@pytest.mark.parametrize("corruption", ["decision", "fingerprint", "sender", "bot", "parent"])
async def test_result_verifies_intermediate_answer_before_exposing_accepted_output(runtime, actor, corruption):
    state = await answered_peer_result(runtime, actor)
    async with runtime.database.sessions.begin() as db:
        receipt = await db.scalar(select(BotInputReceipt).where(BotInputReceipt.turn_id == state.first.id))
        if corruption == "decision":
            (await BotClarifications(runtime.database).item(db, state.sent.turn_id)).kind = PENDING
        elif corruption == "fingerprint":
            receipt.fingerprint = "not-the-accepted-answer"
        elif corruption == "sender":
            receipt.sender_id = actor.id
        elif corruption == "bot":
            receipt.bot_id = state.source.id
        else:
            receipt.parent_turn_id = state.parent.id
    with pytest.raises(PermissionError):
        await state.execution.result(state.scope, state.target.id, state.sent.turn_id)


@pytest.mark.parametrize("change", ["grant", "regrant", "membership", "sender", "source_stop", "target_pause"])
async def test_result_after_detached_answers_rechecks_live_source_and_target_authority(runtime, actor, change):
    state = await answered_peer_result(runtime, actor)
    if change in {"grant", "regrant"}:
        await runtime.database.bot_peers.revoke(
            actor, state.source.id, state.grant.id, state.grant.revision,
        )
        if change == "regrant":
            await runtime.database.bot_peers.add(actor, state.source.id, grant(
                await runtime.database.bots.read(actor, state.source.id),
                await runtime.database.bots.read(actor, state.target.id),
            ))
    elif change == "membership":
        bot = await runtime.database.bots.read(actor, state.source.id)
        await runtime.database.bots.remove_member(
            actor, bot.id, BotMemberRemove(revision=bot.revision, user_id=state.member.id),
        )
    elif change == "sender":
        async with runtime.database.sessions.begin() as db:
            (await db.get(User, state.member.id)).auth_version += 1
    elif change == "source_stop":
        await runtime.database.stop(state.member, state.parent.session_id)
    else:
        bot = await runtime.database.bots.read(actor, state.target.id)
        await runtime.database.bots.control(actor, bot.id, BotControl(revision=bot.revision, action="pause"))
    with pytest.raises((HTTPException, PermissionError)):
        await state.execution.result(state.scope, state.target.id, state.sent.turn_id)


async def test_peer_causal_path_stops_at_eight_distinct_bots(runtime, actor):
    bots, peers = runtime.database.bots, runtime.database.bot_peers
    chain = [(await create(runtime, actor, f"chain-{index}")).bot for index in range(9)]
    for source, target in pairwise(chain):
        await peers.add(actor, source.id, grant(
            await bots.read(actor, source.id), await bots.read(actor, target.id),
        ))
    _, context = await active_bot(runtime, actor, chain[0].id)
    service = BotPeerExecution(runtime.database)
    for index, target in enumerate(chain[1:8]):
        submitted = await service.send(context.scope, f"hop-{index}", BotPeerInput(
            target_bot_id=target.id, message="Bounded next step.",
        ))
        assert (await runtime.database.claim_next()).id == submitted.turn_id
        context = await runtime.admission.prepare(submitted.turn_id)
    assert len(context.scope.bot.peer.path) == 8
    with pytest.raises(HTTPException) as bounded:
        await service.send(context.scope, "ninth", BotPeerInput(target_bot_id=chain[8].id, message="Too far."))
    assert bounded.value.status_code == 409
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "peer")))) == 7


async def test_peer_reads_do_not_cross_web_slack_or_ungranted_bot_boundaries(runtime, actor):
    from moyai.bot_execution_models import BotSession
    from moyai.contracts import NewSession

    _, target, _, _, _, prepared = await pair(runtime, actor)
    service = BotPeerExecution(runtime.database)
    submitted = await service.send(prepared.scope, "peer", BotPeerInput(target_bot_id=target.id, message="Task."))
    personal = await runtime.database.create_session(actor, NewSession(visibility="private"))
    for target_id, session_id in ((target.id, personal.id), (personal.id, submitted.session_id)):
        with pytest.raises((HTTPException, PermissionError)):
            await service.read(prepared.scope, target_id, session_id)
    async with runtime.database.sessions.begin() as db:
        (await db.get(BotSession, submitted.session_id)).audience = "slack:private"
    with pytest.raises(HTTPException) as isolated:
        await service.read(prepared.scope, target.id, submitted.session_id)
    assert isolated.value.status_code == 404
