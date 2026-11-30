"""Access requests must never bypass the existing membership authority."""

import asyncio
import json

import pytest
from fastapi import HTTPException
from sqlalchemy import func, select, update
from test_application_boundaries import sign_in
from test_bots import create, person

from moyai.bot_access_contracts import BotAccessDecision, BotAccessEdit
from moyai.bot_access_requests import BotAccessRequestsService
from moyai.bot_contracts import BotControl, BotDelete, BotMemberEdit, BotMemberRemove, BotPermissions
from moyai.bot_deletion import BotDeletionService
from moyai.bot_models import Bot, BotAccessRequest, BotChange, BotMembership
from moyai.models import Session, User, new_id


def request(revision=0, **changes):
    return BotAccessEdit(**{"revision": revision, "action": "request", "reason": "Review release evidence.", **changes})


def decision(item, **changes):
    return BotAccessDecision(**{
        "revision": item.revision, "bot_revision": item.bot_revision,
        "action": "approve", "acknowledge_history": True, **changes,
    })


async def pending(service, actor, bot_id):
    return (await service.listing(actor, bot_id=bot_id)).items[0]


async def test_receipts_cannot_distinguish_private_missing_archived_or_deleted_bots(runtime, actor):
    service = BotAccessRequestsService(runtime.database)
    outsider = await person(runtime)
    ids = [new_id()]
    for key, state in [("private", "active"), ("archive", "archived"), ("deleted", "deleted")]:
        bot = (await create(runtime, actor, key)).bot
        async with runtime.database.sessions.begin() as db:
            await db.execute(update(Bot).where(Bot.id == bot.id).values(state=state))
        ids.append(bot.id)
    for bot_id in ids:
        assert (await service.status(outsider, bot_id)).model_dump() == {"state": "not_requested", "revision": 0}
        sent = await service.edit(outsider, bot_id, request())
        assert sent.model_dump() == {"state": "pending", "revision": 1}
        assert (await service.edit(outsider, bot_id, request(1))).model_dump() == sent.model_dump()
        cancelled = await service.edit(outsider, bot_id, request(1, action="cancel"))
        assert cancelled.model_dump() == {"state": "cancelled", "revision": 2}
        assert (await service.edit(outsider, bot_id, request(2))).model_dump() == {"state": "pending", "revision": 3}
    notifications = await service.listing(actor, bot_id=None)
    assert len(notifications.items) == 1 and notifications.items[0].bot_id == ids[1]
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Session)) == 0
        rows = list(await db.scalars(select(BotAccessRequest)))
        assert len(rows) == 4 and all("release evidence" not in row.reason for row in rows)


async def test_approval_reuses_grants_preserves_other_permissions_and_revocation(runtime, actor):
    bots, service = runtime.database.bots, BotAccessRequestsService(runtime.database)
    requester = await person(runtime)
    bot = (await create(runtime, actor)).bot
    await bots.set_member(actor, bot.id, BotMemberEdit(
        revision=1, username=requester.username, permissions=BotPermissions(can_configure=True),
    ))
    await service.edit(requester, bot.id, request())
    item = await pending(service, actor, bot.id)
    with pytest.raises(HTTPException) as ack:
        await service.decide(actor, bot.id, item.id, decision(item, acknowledge_history=False))
    assert ack.value.status_code == 409
    result = await service.decide(actor, bot.id, item.id, decision(item))
    assert result.state == "approved"
    assert (await service.status(requester, bot.id)).state == "granted"
    shared = await bots.read(requester, bot.id)
    assert shared.permissions == BotPermissions(can_use=True, can_configure=True)
    assert (await service.listing(actor, bot_id=None)).total == 0
    async with runtime.database.sessions() as db:
        record = await db.get(BotChange, (bot.id, 3))
        assert record.action == "access_approved" and record.actor_id == actor.id
        assert json.loads(runtime.security.unseal(record.detail))["requester_id"] == requester.id
        assert (await db.get(Bot, bot.id)).authority_revision == 3
    await bots.remove_member(actor, bot.id, BotMemberRemove(revision=3, user_id=requester.id))
    assert (await service.status(requester, bot.id)).state == "not_requested"
    await service.edit(requester, bot.id, request(result.revision))
    assert (await service.listing(actor, bot_id=None)).total == 1


async def test_share_only_maintainer_can_review_without_reading_chat_or_self_approving(runtime, actor):
    bots, service = runtime.database.bots, BotAccessRequestsService(runtime.database)
    sharer, reader = await person(runtime, "sharer"), await person(runtime, "reader")
    bot = (await create(runtime, actor)).bot
    await bots.set_member(actor, bot.id, BotMemberEdit(
        revision=1, username=sharer.username, permissions=BotPermissions(can_share=True),
    ))
    await service.edit(reader, bot.id, request())
    item = await pending(service, sharer, bot.id)
    assert (await service.listing(sharer, bot_id=None)).total == 0  # creator notification
    with pytest.raises(HTTPException) as no_chat:
        await runtime.database.bot_execution.open(sharer, bot.id)
    assert no_chat.value.status_code == 403
    await service.decide(sharer, bot.id, item.id, decision(item))
    await service.edit(sharer, bot.id, request())
    own = await pending(service, sharer, bot.id)
    with pytest.raises(HTTPException) as self_approval:
        await service.decide(sharer, bot.id, own.id, decision(own))
    assert self_approval.value.status_code == 403
    assert not (await bots.read(sharer, bot.id)).permissions.can_use


@pytest.mark.parametrize("mutation", ["cancel", "disabled", "bot_changed", "archive", "deleted", "maintainer_revoked"])
async def test_review_rechecks_request_bot_requester_and_reviewer(runtime, actor, mutation):
    bots, service = runtime.database.bots, BotAccessRequestsService(runtime.database)
    reader, sharer = await person(runtime), await person(runtime, "sharer")
    bot = (await create(runtime, actor)).bot
    await bots.set_member(actor, bot.id, BotMemberEdit(
        revision=1, username=sharer.username, permissions=BotPermissions(can_share=True),
    ))
    await service.edit(reader, bot.id, request())
    item = await pending(service, sharer, bot.id)
    if mutation == "cancel":
        await service.edit(reader, bot.id, request(1, action="cancel"))
    elif mutation == "disabled":
        async with runtime.database.sessions.begin() as db:
            await db.execute(update(User).where(User.id == reader.id).values(enabled=False))
    elif mutation == "maintainer_revoked":
        await bots.remove_member(actor, bot.id, BotMemberRemove(revision=2, user_id=sharer.id))
    elif mutation in {"archive", "bot_changed"}:
        await bots.control(actor, bot.id, BotControl(revision=2, action="archive" if mutation == "archive" else "pause"))
    else:
        async with runtime.database.sessions.begin() as db:
            await db.execute(update(Bot).where(Bot.id == bot.id).values(state="deleted"))
    with pytest.raises(HTTPException):
        await service.decide(sharer, bot.id, item.id, decision(item))
    async with runtime.database.sessions() as db:
        assert await db.get(BotMembership, (bot.id, reader.id)) is None


async def test_decline_and_rerequest_preserve_identity_and_old_decisions_cannot_apply(runtime, actor):
    service = BotAccessRequestsService(runtime.database)
    reader = await person(runtime)
    bot = (await create(runtime, actor)).bot
    await service.edit(reader, bot.id, request())
    item = await pending(service, actor, bot.id)
    declined = await service.decide(actor, bot.id, item.id, decision(item, action="decline"))
    assert (await service.status(reader, bot.id)).state == "declined"
    await service.edit(reader, bot.id, request(declined.revision, reason="New request"))
    second = await pending(service, actor, bot.id)
    assert second.id == item.id and second.reason == "New request" and second.revision > item.revision
    with pytest.raises(HTTPException) as stale:
        await service.decide(actor, bot.id, item.id, decision(item))
    assert stale.value.status_code == 409
    await service.decide(actor, bot.id, second.id, decision(second))


async def test_parallel_requests_have_one_receipt_and_cancel_or_approve_never_grants_after_cancel(runtime, actor):
    service = BotAccessRequestsService(runtime.database)
    reader = await person(runtime)
    bot = (await create(runtime, actor)).bot
    results = await asyncio.gather(*(service.edit(reader, bot.id, request()) for _ in range(3)), return_exceptions=True)
    assert sum(not isinstance(r, Exception) for r in results) == 1
    assert all(not isinstance(r, Exception) or isinstance(r, HTTPException) and r.status_code == 409 for r in results)
    item = await pending(service, actor, bot.id)
    results = await asyncio.gather(
        service.edit(reader, bot.id, request(1, action="cancel")),
        service.decide(actor, bot.id, item.id, decision(item)), return_exceptions=True,
    )
    status = await service.status(reader, bot.id)
    assert status.state in {"cancelled", "granted"}
    async with runtime.database.sessions() as db:
        member = await db.get(BotMembership, (bot.id, reader.id))
        assert bool(member and member.can_use) == (status.state == "granted")
        assert await db.scalar(select(func.count()).select_from(BotAccessRequest)) == 1
    assert any(not isinstance(r, Exception) for r in results)


async def test_cursor_and_notifications_are_scoped_and_direct_grants_clear_pending_items(runtime, actor):
    service, bots = BotAccessRequestsService(runtime.database), runtime.database.bots
    reader, other = await person(runtime), await person(runtime, "other")
    one, two = (await create(runtime, actor)).bot, (await create(runtime, actor, "two")).bot
    alien = (await create(runtime, other)).bot
    for bot in [one, two, alien]:
        await service.edit(reader, bot.id, request())
    first = await service.listing(actor, bot_id=None, limit=1)
    assert first.total == 2 and first.next_cursor
    second = await service.listing(actor, bot_id=None, before=first.next_cursor, limit=1)
    assert len(second.items) == 1 and second.next_cursor is None
    assert {first.items[0].bot_id, second.items[0].bot_id} == {one.id, two.id}
    with pytest.raises(HTTPException) as hidden:
        await service.listing(other, bot_id=None, before=first.next_cursor)
    assert hidden.value.status_code == 404
    await bots.set_member(actor, one.id, BotMemberEdit(
        revision=1, username=reader.username, permissions=BotPermissions(can_use=True), acknowledge_history=True,
    ))
    assert (await service.listing(actor, bot_id=one.id)).total == 0
    assert (await service.status(reader, one.id)).state == "granted"


async def test_http_requester_response_is_typed_private_and_cannot_review(runtime, actor):
    owner = await person(runtime, "owner")
    bot = (await create(runtime, owner)).bot
    async with sign_in(runtime) as client:
        path = f"/api/bots/{bot.id}/access-request"
        response = await client.get(path)
        assert response.json() == {"state": "not_requested", "revision": 0}
        assert response.headers["Cache-Control"] == "no-store"
        response = await client.put(path, json={"revision": 0, "action": "request", "reason": "Please review"})
        assert response.status_code == 200 and response.json() == {"state": "pending", "revision": 1}
        assert (await client.get(f"/api/bots/{bot.id}/access-requests")).status_code == 404
        assert (await client.get("/api/bot-access-requests")).json()["total"] == 0
        assert (await client.get(f"/api/bots/{bot.id}")).status_code == 404
        assert (await client.post(f"/api/bots/{bot.id}/conversation")).status_code == 404


async def test_bot_removal_erases_reasons_without_changing_opaque_pending_receipts(runtime, actor):
    service = BotAccessRequestsService(runtime.database)
    reader = await person(runtime)
    bot = (await create(runtime, actor)).bot
    await service.edit(reader, bot.id, request())
    before = await service.status(reader, bot.id)
    deletion = BotDeletionService(runtime)
    await deletion.request(actor, bot.id, BotDelete(revision=1, request_key="delete-local-bot", confirm_name=bot.name))
    assert await deletion.finish(bot.id)
    assert await service.status(reader, bot.id) == before
    assert (await service.listing(actor, bot_id=None)).total == 0
    async with runtime.database.sessions() as db:
        row = await db.scalar(select(BotAccessRequest))
        assert runtime.security.unseal(row.reason) == b""


async def test_pending_request_limit_does_not_depend_on_target_existence(runtime, actor):
    service = BotAccessRequestsService(runtime.database)
    async with runtime.database.sessions.begin() as db:
        db.add_all([BotAccessRequest(
            bot_id=new_id(), requester_id=actor.id, state="pending", reason=runtime.security.seal(""),
        ) for _ in range(50)])
    with pytest.raises(HTTPException) as limited:
        await service.edit(actor, new_id(), request())
    assert limited.value.status_code == 429
