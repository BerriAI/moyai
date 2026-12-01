"""Commitment lifecycle and native admission; live model proof is separate."""

import asyncio
import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import select, update
from test_application_boundaries import sign_in
from test_bot_execution import active_bot, authorize, share
from test_bot_resources import access, connection
from test_bot_restart import restart
from test_bot_tasks import edit, ticket
from test_bots import create, person
from test_delegated_sessions import finish

from moyai.bot_contracts import BotControl, BotDelete, BotMemberRemove
from moyai.bot_deletion import BotDeletionService
from moyai.bot_promise_contracts import BotPromiseClose, BotPromiseCreate, BotPromiseRedate
from moyai.bot_promise_models import BotPromise, BotPromiseChange, BotPromiseWake
from moyai.bot_task_contracts import BotTaskAssignment, BotTaskMutation
from moyai.delegation import DelegationService
from moyai.models import Connection, Message, Turn, User


async def commitment(runtime, actor, *, bot=None, scope=None, key="commitment", **fields):
    bot = bot or (await create(runtime, actor)).bot
    task = await ticket(runtime, actor, bot.id, key=key)
    if scope is None:
        _, prepared = await active_bot(runtime, actor, bot.id, key=key)
        scope = prepared.scope
    body = BotPromiseCreate(
        request_key=key, outcome="Check release evidence and report the result",
        owed_to="Tin in this conversation", **fields,
    )
    promise = await runtime.database.bot_promises.mutate(
        None, bot.id, body, task_id=task.id, scope=scope, input_id=scope.turn_id,
    )
    return bot, task, scope, body, promise


async def wake_turn(runtime, promise):
    async with runtime.database.sessions() as db:
        wake = (await db.scalars(select(BotPromiseWake).where(
            BotPromiseWake.promise_id == promise.id, BotPromiseWake.status == "admitted",
        ).order_by(BotPromiseWake.created_at.desc()))).first()
        return await db.get(Turn, wake.turn_id)


async def test_creation_is_idempotent_sealed_and_defaults_to_thirty_minutes(runtime, actor):
    at = datetime.now(UTC)
    bot, task, scope, body, promise = await commitment(runtime, actor)
    assert at + timedelta(minutes=29) < datetime.fromisoformat(promise.due_at) < datetime.now(UTC) + timedelta(minutes=30)
    service = runtime.database.bot_promises
    rows = await asyncio.gather(*(service.mutate(
        None, bot.id, body, task_id=task.id, scope=scope,
    ) for _ in range(3)))
    assert rows == [promise] * 3
    with pytest.raises(HTTPException) as conflict:
        await service.mutate(None, bot.id, body.model_copy(update={
            "outcome": "A different commitment",
        }), task_id=task.id, scope=scope)
    assert conflict.value.status_code == 409
    async with runtime.database.sessions() as db:
        row = await db.get(BotPromise, promise.id)
        assert body.outcome not in row.outcome and body.owed_to not in row.owed_to
        assert service.authority(row).bot == scope.bot
        assert len(list(await db.scalars(select(BotPromiseChange)))) == 1


async def test_due_validation_redate_limit_terminal_close_and_concurrent_writers(runtime, actor):
    with pytest.raises(ValidationError):
        BotPromiseCreate(outcome="Result", owed_to="Tin", request_key="naive", due_at=datetime.now())
    bot, task, scope, body, promise = await commitment(runtime, actor)
    service = runtime.database.bot_promises
    for due in (datetime.now(UTC) - timedelta(seconds=1), datetime.now(UTC) + timedelta(days=366)):
        with pytest.raises(HTTPException) as invalid:
            await service.mutate(None, bot.id, body.model_copy(update={
                "request_key": str(due), "due_at": due,
            }), task_id=task.id, scope=scope)
        assert invalid.value.status_code == 422
    for version in range(1, 4):
        request = BotPromiseRedate(
            request_key=f"redate-{version}", version=version, note="Waiting for evidence",
            due_at=datetime.now(UTC) + timedelta(hours=version),
        )
        promise = await service.mutate(actor, bot.id, request, promise_id=promise.id)
        assert await service.mutate(actor, bot.id, request, promise_id=promise.id) == promise
    with pytest.raises(HTTPException):
        await service.mutate(actor, bot.id, request.model_copy(update={
            "request_key": "fourth", "version": 4,
        }), promise_id=promise.id)
    results = await asyncio.gather(*(service.mutate(actor, bot.id, BotPromiseClose(
        version=4, request_key=f"close-{state}", state=state, note="Evidence checked",
    ), promise_id=promise.id) for state in ("delivered", "withdrawn")), return_exceptions=True)
    assert sum(isinstance(item, HTTPException) and item.status_code == 409 for item in results) == 1
    assert (await service.listing(actor, bot.id)).items == []
    closed, = (await service.listing(actor, bot.id, state=None)).items
    assert closed.version == 5 and closed.redates == 3
    assert await service.wakes.step(promise.id, datetime.now(UTC) + timedelta(days=2)) == {
        "terminal": True, "wake_at": None,
    }


async def test_deadlines_deduplicate_are_generated_and_cannot_grant_new_resources(runtime, actor):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    await runtime.database.bot_resources.add(actor, bot.id, access(source))
    bot, _, scope, _, promise = await commitment(runtime, actor, bot=bot)
    newer = await connection(runtime, actor)
    await runtime.database.bot_resources.add(actor, bot.id, access(newer, revision=2))
    due = datetime.fromisoformat(promise.due_at)
    service = runtime.database.bot_promises
    assert await service.wakes.step(promise.id, due - timedelta(seconds=1)) == {
        "terminal": False, "wake_at": promise.due_at,
    }
    await asyncio.gather(*(service.wakes.step(promise.id, due) for _ in range(3)))
    turn = await wake_turn(runtime, promise)
    authority, grants = await authorize(runtime, turn)
    assert authority.resources == scope.bot.resources
    assert [grant.id for grant in grants] == [source.id]
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(BotPromiseWake)))) == 1
        message = (await db.scalars(select(Message).where(Message.turn_id == turn.id))).one()
        assert message.role == "system" and message.author_id is None
        assert await runtime.database.human_origin(db, replace(scope, turn_id=turn.id, bot=authority)) is None
    await service.wakes.step(promise.id, due + timedelta(days=1))
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(BotPromiseWake)))) == 2
    await service.wakes.step(promise.id, due + timedelta(days=7))
    expired, = (await service.listing(actor, bot.id, state=None)).items
    assert expired.state == "unconfirmed" and expired.version == 2


@pytest.mark.parametrize("change", ["membership", "sender", "payer", "connection", "pause"])
async def test_due_wakes_revalidate_original_authority_and_keep_blocked_obligations(runtime, actor, change):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    await runtime.database.bot_resources.add(actor, bot.id, access(source))
    member = await person(runtime)
    await share(runtime, actor, await runtime.database.bots.read(actor, bot.id), member)
    _, prepared = await active_bot(runtime, member, bot.id)
    _, _, _, _, promise = await commitment(runtime, actor, bot=bot, scope=prepared.scope)
    current = await runtime.database.bots.read(actor, bot.id)
    if change == "membership":
        await runtime.database.bots.remove_member(actor, bot.id, BotMemberRemove(
            revision=current.revision, user_id=member.id,
        ))
    elif change == "pause":
        await runtime.database.bots.control(actor, bot.id, BotControl(revision=current.revision, action="pause"))
    else:
        async with runtime.database.sessions.begin() as db:
            if change == "connection":
                await db.execute(update(Connection).where(Connection.id == source.id).values(enabled=False))
            else:
                await db.execute(update(User).where(User.id == (actor.id if change == "payer" else member.id)).values(
                    auth_version=User.auth_version + 1,
                ))
    service = runtime.database.bot_promises
    due = datetime.fromisoformat(promise.due_at)
    for _ in range(2):
        result = await service.wakes.step(promise.id, due)
        assert result == {"terminal": False, "wake_at": (due + timedelta(days=1)).isoformat()}
    async with runtime.database.sessions() as db:
        row = await db.get(BotPromise, promise.id)
        wake = (await db.scalars(select(BotPromiseWake))).one()
        assert row.state == "open" and wake.status == "blocked" and wake.turn_id is None
        assert row.last_wake_status == ("paused" if change == "pause" else "blocked")
    assert (await service.wakes.step(promise.id, due + timedelta(days=7)))["terminal"]


@pytest.mark.parametrize("change", ["close", "redate"])
async def test_obsolete_queued_wake_cannot_start(runtime, actor, change):
    bot, _, _, _, promise = await commitment(runtime, actor)
    service = runtime.database.bot_promises
    await service.wakes.step(promise.id, datetime.fromisoformat(promise.due_at))
    turn = await wake_turn(runtime, promise)
    body = BotPromiseClose(version=1, request_key="close", state="withdrawn", note="No longer owed") if change == "close" else BotPromiseRedate(
        version=1, request_key="move", due_at=datetime.now(UTC) + timedelta(hours=3), note="New due time",
    )
    await service.mutate(actor, bot.id, body, promise_id=promise.id)
    with pytest.raises(PermissionError, match="changed before"):
        await authorize(runtime, turn)


async def test_replacement_coordinator_inherits_and_running_wake_can_close_itself(runtime, actor):
    bot, _, _, _, promise = await commitment(runtime, actor)
    await restart(runtime, actor, bot.id)
    service = runtime.database.bot_promises
    await service.wakes.step(promise.id, datetime.fromisoformat(promise.due_at))
    turn = await wake_turn(runtime, promise)
    assert (await runtime.database.claim_next()).id == turn.id
    prepared = await runtime.admission.prepare(turn.id)
    assert prepared.scope.bot.promise.promise_id == promise.id
    closed = await service.mutate(None, bot.id, BotPromiseClose(
        version=1, request_key="delivered", state="delivered", note="Evidence read and reported here",
    ), promise_id=promise.id, scope=prepared.scope)
    assert closed.state == "delivered"
    await authorize(runtime, turn, scope=prepared.scope)
    await finish(runtime, prepared, "The result is confirmed.")


async def test_child_visibility_and_controls_and_deleted_ticket_obligations(runtime, actor):
    bot, task, scope, _, promise = await commitment(runtime, actor)
    _, other, _, _, foreign = await commitment(runtime, actor, bot=bot, scope=scope, key="another")
    child = await DelegationService(runtime.database).start(
        scope, "child", "Check assigned evidence", assignment=BotTaskAssignment(task_id=task.id, version=1),
    )
    child_turn = await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(child_turn.id)
    assert child_turn.session_id == child["session_id"]
    service = runtime.database.bot_promises
    assert [row.id for row in (await service.listing(None, bot.id, scope=prepared.scope)).items] == [promise.id]
    with pytest.raises(HTTPException):
        await service.listing(None, bot.id, task_id=other.id, scope=prepared.scope)
    for identity in (promise.id, foreign.id):
        with pytest.raises(HTTPException):
            await service.mutate(None, bot.id, BotPromiseClose(
                version=1, request_key="child-close", state="delivered", note="Child assertion",
            ), promise_id=identity, scope=prepared.scope)
    removed = await runtime.database.bot_tasks.mutate(actor, bot.id, "delete", BotTaskMutation(
        version=2, request_key="remove",
    ), task_id=task.id)
    assert removed.deleted
    saved = next(row for row in (await service.listing(actor, bot.id)).items if row.id == promise.id)
    assert saved.state == "open" and saved.task_deleted
    await service.wakes.step(promise.id, datetime.fromisoformat(promise.due_at))
    assert await wake_turn(runtime, promise)


async def test_other_persons_status_update_wakes_under_original_requester(runtime, actor):
    bot, task, _, _, promise = await commitment(runtime, actor)
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    updated = await edit(runtime, member, task, status="in_review")
    assert await edit(runtime, member, task, status="in_review") == updated
    at = datetime.now(UTC)
    service = runtime.database.bot_promises
    await service.wakes.step(promise.id, at)
    turn = await wake_turn(runtime, promise)
    assert turn.actor_id == actor.id and turn.actor_id != member.id
    async with runtime.database.sessions() as db:
        wake = (await db.scalars(select(BotPromiseWake))).one()
        assert wake.reason == "task_status"
    await service.wakes.step(promise.id, at)
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(BotPromiseWake)))) == 1


async def test_bot_deletion_erases_commitments_and_audit_content(runtime, actor):
    bot, _, scope, _, promise = await commitment(runtime, actor)
    await finish(runtime, await runtime.admission.prepare(scope.turn_id), "Commitment saved.")
    deletion = BotDeletionService(runtime)
    await deletion.request(actor, bot.id, BotDelete(
        revision=bot.revision, request_key="delete-promise-bot", confirm_name=bot.name,
    ))
    assert await deletion.finish(bot.id)
    async with runtime.database.sessions() as db:
        row = await db.get(BotPromise, promise.id)
        assert row.state == "withdrawn"
        for content in (row.outcome, row.owed_to, row.note, row.authority):
            assert runtime.security.unseal(content) == b""
        for audit in await db.scalars(select(BotPromiseChange)):
            assert json.loads(runtime.security.unseal(audit.detail)) == {}
    assert (await runtime.database.bot_promises.wakes.step(promise.id, datetime.now(UTC)))["terminal"]


async def test_typed_http_contract_and_cross_bot_rejection(runtime, actor):
    bot, _, _, _, promise = await commitment(runtime, actor)
    foreign = (await create(runtime, actor, "foreign")).bot
    async with sign_in(runtime) as client:
        response = await client.get(f"/api/bots/{bot.id}/promises")
        assert response.status_code == 200 and response.headers["Cache-Control"] == "no-store"
        assert response.json()["items"][0] == promise.model_dump(mode="json")
        for query in ("limit=101", "state=unknown", "task_id=invalid"):
            assert (await client.get(f"/api/bots/{bot.id}/promises?{query}")).status_code == 422
        body = {"version": 1, "request_key": "close", "state": "withdrawn", "note": "No longer owed"}
        assert (await client.post(f"/api/bots/{foreign.id}/promises/{promise.id}/close", json=body)).status_code == 404
        assert (await client.post(f"/api/bots/{bot.id}/promises/{promise.id}/close", json=body)).status_code == 200


@pytest.mark.parametrize("delayed", ["activity", "queued_turn"])
async def test_recovery_after_expiry_cannot_start_an_old_followup(runtime, actor, delayed):
    _, _, _, _, promise = await commitment(runtime, actor)
    service = runtime.database.bot_promises
    if delayed == "queued_turn":
        await service.wakes.step(promise.id, datetime.fromisoformat(promise.due_at))
        turn = await wake_turn(runtime, promise)
    overdue = datetime.now(UTC) - timedelta(days=8)
    # Persist the state left by a long outage. The activity's scheduled
    # timestamp and the admitted turn stay old; wall time has moved on.
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(BotPromise).where(BotPromise.id == promise.id).values(due_at=overdue.isoformat()))
    if delayed == "activity":
        assert (await service.wakes.step(promise.id, overdue))["terminal"]
        async with runtime.database.sessions() as db:
            assert not list(await db.scalars(select(BotPromiseWake)))
    else:
        with pytest.raises(PermissionError):
            await authorize(runtime, turn)
