"""Cross-creator access requires both source consent and target review."""

from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from test_bot_execution import share
from test_bot_peers import grant
from test_bots import create, person

from moyai.bot_contracts import BotControl, BotMemberEdit, BotPermissions
from moyai.bot_models import Bot, BotMembership
from moyai.bot_peer_models import BotPeerGrant, BotPeerRequest
from moyai.bot_peer_request_contracts import BotPeerRequestDecision, BotPeerRequestEdit


def request(revision=0, **changes):
    return BotPeerRequestEdit(
        revision=revision, action="request", acknowledge_audience=True, reason="Release assistance",
    ).model_copy(update=changes)


def decision(review, **changes):
    return BotPeerRequestDecision(
        revision=review.revision, source_revision=review.source_revision,
        target_revision=review.target_revision, action="approve", acknowledge_audience=True,
    ).model_copy(update=changes)


async def test_cross_creator_request_discloses_source_for_review_but_no_private_target_data(runtime, actor):
    database = runtime.database
    other = await person(runtime)
    source = (await create(runtime, actor, "Coordinator")).bot
    target = (await create(runtime, other, "Private specialist")).bot
    requests = database.bot_peer_requests
    sent = await requests.edit(actor, source.id, target.id, request())
    missing = await requests.edit(actor, source.id, str(uuid4()), request())
    assert sent.model_dump(exclude={"target_bot_id"}) == missing.model_dump(exclude={"target_bot_id"})
    assert sent.state == "pending"
    with pytest.raises(HTTPException) as denied:
        await database.bots.read(actor, target.id)
    assert denied.value.status_code == 404
    reviews = await requests.reviews(other)
    assert reviews.total == 1
    review = reviews.items[0]
    assert review.source_name == source.name and review.target_name == target.name
    assert review.requester_id == actor.id and review.reason == "Release assistance"
    assert review.source_user_count == 1 and review.source_bot_count == 0
    approved = await requests.decide(other, target.id, review.id, decision(review))
    assert approved.state == "approved"
    assert (await requests.status(actor, source.id, target.id)).state == "granted"
    assert (await requests.reviews(other)).total == 0
    async with database.sessions() as db:
        assert await db.get(BotMembership, (target.id, actor.id)) is None
        assert (await db.scalar(select(BotPeerGrant))).granted_by == other.id
        row = await db.scalar(select(BotPeerRequest).where(BotPeerRequest.target_bot_id == target.id))
        assert row.reason != "Release assistance"
        assert database.security.unseal(row.reason).decode() == "Release assistance"
    with pytest.raises(HTTPException) as hidden:
        await database.bots.read(actor, target.id)
    assert hidden.value.status_code == 404


async def test_request_requires_source_configure_and_explicit_disclosure(runtime, actor):
    source = (await create(runtime, actor, "source")).bot
    member = await person(runtime)
    await share(runtime, actor, source, member)
    requests = runtime.database.bot_peer_requests
    target = str(uuid4())
    for action in [
        requests.status(member, source.id, target),
        requests.sent(member, source.id),
        requests.edit(member, source.id, target, request()),
    ]:
        with pytest.raises(HTTPException) as denied:
            await action
        assert denied.value.status_code == 403
    with pytest.raises(HTTPException) as acknowledgment:
        await requests.edit(actor, source.id, target, request(acknowledge_audience=False))
    assert acknowledgment.value.status_code == 409
    with pytest.raises(HTTPException) as self_request:
        await requests.edit(actor, source.id, source.id, request())
    assert self_request.value.status_code == 422


async def test_exact_retries_cancel_decline_and_re_request_keep_one_identity(runtime, actor):
    database, requests = runtime.database, runtime.database.bot_peer_requests
    other = await person(runtime)
    source = (await create(runtime, actor, "source")).bot
    target = (await create(runtime, other, "target")).bot
    first = await requests.edit(actor, source.id, target.id, request())
    assert await requests.edit(actor, source.id, target.id, request()) == first
    cancel = BotPeerRequestEdit(revision=first.revision, action="cancel")
    cancelled = await requests.edit(actor, source.id, target.id, cancel)
    assert cancelled.state == "cancelled"
    assert await requests.edit(actor, source.id, target.id, cancel) == cancelled
    with pytest.raises(HTTPException):
        await requests.edit(actor, source.id, target.id, request())
    pending = await requests.edit(actor, source.id, target.id, request(cancelled.revision))
    review = (await requests.reviews(other)).items[0]
    declined = await requests.decide(other, target.id, review.id, decision(review, action="decline"))
    assert declined.state == "declined"
    assert (await requests.status(actor, source.id, target.id)).state == "declined"
    repeated = await requests.edit(actor, source.id, target.id, request(declined.revision))
    assert repeated.state == "pending" and repeated.revision > pending.revision
    assert (await requests.reviews(other)).items[0].id == review.id
    async with database.sessions() as db:
        assert len(list(await db.scalars(select(BotPeerRequest)))) == 1


@pytest.mark.parametrize("change", ["source_revision", "target_revision", "request_revision", "ack", "source_permission", "review_permission"])
async def test_review_rechecks_both_bots_current_request_and_permissions(runtime, actor, change):
    database, requests = runtime.database, runtime.database.bot_peer_requests
    other = await person(runtime)
    source = (await create(runtime, actor, "source")).bot
    target = (await create(runtime, other, "target")).bot
    await requests.edit(actor, source.id, target.id, request())
    review = (await requests.reviews(other)).items[0]
    body = decision(review)
    if change.endswith("revision"):
        field = "revision" if change == "request_revision" else change
        body = body.model_copy(update={field: getattr(body, field) + 1})
    elif change == "ack":
        body = body.model_copy(update={"acknowledge_audience": False})
    elif change == "source_permission":
        async with database.sessions.begin() as db:
            from moyai.models import User
            (await db.get(User, actor.id)).enabled = False
    elif change == "review_permission":
        other = actor
    with pytest.raises(HTTPException):
        await requests.decide(other, target.id, review.id, body)
    async with database.sessions() as db:
        assert not list(await db.scalars(select(BotPeerGrant)))


async def test_share_only_reviewer_can_grant_but_requester_cannot_self_approve(runtime, actor):
    database, requests = runtime.database, runtime.database.bot_peer_requests
    owner = await person(runtime, "target-owner")
    reviewer = await person(runtime, "reviewer")
    source = (await create(runtime, actor, "source")).bot
    target = (await create(runtime, owner, "target")).bot
    shared = await database.bots.set_member(owner, target.id, BotMemberEdit(
        revision=target.revision, username=reviewer.username,
        permissions=BotPermissions(can_share=True), acknowledge_history=False,
    ))
    await database.bots.set_member(owner, target.id, BotMemberEdit(
        revision=shared.revision, username=actor.username,
        permissions=BotPermissions(can_share=True), acknowledge_history=False,
    ))
    await requests.edit(actor, source.id, target.id, request())
    review = (await requests.reviews(reviewer, target_id=target.id)).items[0]
    with pytest.raises(HTTPException) as self_review:
        await requests.decide(actor, target.id, review.id, decision(review))
    assert self_review.value.status_code == 403
    assert (await requests.decide(reviewer, target.id, review.id, decision(review))).state == "approved"
    async with database.sessions() as db:
        assert not (await database.bots.permissions(db, await db.get(Bot, target.id), reviewer)).can_use


@pytest.mark.parametrize("endpoint", ["source", "target"])
async def test_archive_does_not_restore_requests_and_clears_request_notes(runtime, actor, endpoint):
    database, requests = runtime.database, runtime.database.bot_peer_requests
    other = await person(runtime)
    source = (await create(runtime, actor, "source")).bot
    target = (await create(runtime, other, "target")).bot
    await requests.edit(actor, source.id, target.id, request())
    chosen, owner = (source, actor) if endpoint == "source" else (target, other)
    chosen = await database.bots.read(owner, chosen.id)
    archived = await database.bots.control(owner, chosen.id, BotControl(revision=chosen.revision, action="archive"))
    await database.bots.control(owner, chosen.id, BotControl(revision=archived.revision, action="unarchive"))
    assert not (await requests.reviews(other)).items
    async with database.sessions() as db:
        row = await db.scalar(select(BotPeerRequest))
        assert row.state == "cancelled" and not row.fingerprint
        assert database.security.unseal(row.reason).decode() == ""


async def test_source_audience_counts_and_pages_do_not_expose_other_requests(runtime, actor):
    database, requests = runtime.database, runtime.database.bot_peer_requests
    other = await person(runtime)
    source = (await create(runtime, actor, "source")).bot
    feeder = (await create(runtime, actor, "feeder")).bot
    await share(runtime, actor, source, other)
    await database.bot_peers.add(actor, feeder.id, grant(feeder, await database.bots.read(actor, source.id)))
    targets = [(await create(runtime, other, f"target{index}")).bot for index in range(3)]
    for target in targets:
        await requests.edit(actor, source.id, target.id, request())
    first = await requests.reviews(other, limit=2)
    assert first.total == 3 and len(first.items) == 2 and first.next_cursor
    assert first.items[0].source_user_count == 2 and first.items[0].source_bot_count == 1
    second = await requests.reviews(other, limit=2, before=first.next_cursor)
    assert len(second.items) == 1 and second.next_cursor is None
    assert {item.id for item in first.items}.isdisjoint({item.id for item in second.items})
    sent = await requests.sent(actor, source.id, limit=2)
    assert len(sent.items) == 2 and sent.next_cursor
    assert len((await requests.sent(actor, source.id, before=sent.next_cursor, limit=2)).items) == 1
    with pytest.raises(HTTPException):
        await requests.reviews(actor, before=first.next_cursor)
    with pytest.raises(HTTPException):
        await requests.sent(actor, feeder.id, before=sent.next_cursor)


async def test_http_requests_preserve_typed_receipts_and_review_contracts(runtime, actor):
    from test_application_boundaries import sign_in

    requests = runtime.database.bot_peer_requests
    other = await person(runtime)
    source = (await create(runtime, actor, "source")).bot
    target = (await create(runtime, other, "target")).bot
    async with sign_in(runtime) as client:
        path = f"/api/bots/{source.id}/peer-requests/{target.id}"
        response = await client.get(path)
        assert response.status_code == 200 and response.headers["Cache-Control"] == "no-store"
        assert response.json() == (await requests.status(actor, source.id, target.id)).model_dump(mode="json")
        assert (await client.put(path, json=request().model_dump(mode="json"))).status_code == 200
        sent = await client.get(f"/api/bots/{source.id}/peer-requests")
        assert sent.json() == (await requests.sent(actor, source.id)).model_dump(mode="json")
        assert (await client.get(f"/api/bots/{target.id}/peer-access-requests")).status_code == 404
        assert (await client.get(path.replace(target.id, "not-an-id"))).status_code == 422
        assert (await client.get("/api/bot-peer-access-requests?limit=101")).status_code == 422
        # A request to the signed-in person's bot is visible through both review routes.
        await requests.edit(other, target.id, source.id, request())
        reviews = await client.get(f"/api/bots/{source.id}/peer-access-requests")
        assert reviews.json() == (await requests.reviews(actor, target_id=source.id)).model_dump(mode="json")
        assert (await client.get("/api/bot-peer-access-requests")).json() == (await requests.reviews(actor)).model_dump(mode="json")
        review = (await requests.reviews(actor)).items[0]
        result = await client.put(
            f"/api/bots/{source.id}/peer-access-requests/{review.id}", json=decision(review).model_dump(mode="json"),
        )
        assert result.status_code == 200 and result.json()["state"] == "approved"


async def test_runtime_request_uses_source_configure_and_cannot_expand_captured_authority(runtime, actor):
    from test_bot_execution import active_bot

    from moyai.bot_peer_execution import BotPeerExecution
    from moyai.bot_peer_request_contracts import BotPeerRequestCommand

    other = await person(runtime)
    source = (await create(runtime, actor, "source")).bot
    target = (await create(runtime, other, "target")).bot
    service = BotPeerExecution(runtime.database)
    _, prepared = await active_bot(runtime, actor, source.id)
    assert not prepared.scope.bot.peers
    body = BotPeerRequestCommand(target_bot_id=target.id, **request().model_dump())
    assert (await service.request_status(prepared.scope, target.id)).state == "not_requested"
    assert (await service.request_edit(prepared.scope, body)).state == "pending"
    assert (await service.request_edit(prepared.scope, body)).state == "pending"
    review = (await runtime.database.bot_peer_requests.reviews(other)).items[0]
    await runtime.database.bot_peer_requests.decide(other, target.id, review.id, decision(review))
    with pytest.raises(PermissionError):
        await service.available(prepared.scope)
    with pytest.raises(HTTPException) as hidden:
        await runtime.database.bots.read(actor, target.id)
    assert hidden.value.status_code == 404


async def test_runtime_request_rejects_use_only_and_stopped_source_work(runtime, actor):
    from test_bot_execution import active_bot

    from moyai.bot_peer_execution import BotPeerExecution
    from moyai.bot_peer_request_contracts import BotPeerRequestCommand

    source = (await create(runtime, actor, "source")).bot
    other = await person(runtime)
    await share(runtime, actor, source, other)
    turn, prepared = await active_bot(runtime, other, source.id)
    service = BotPeerExecution(runtime.database)
    body = BotPeerRequestCommand(target_bot_id=uuid4(), **request().model_dump())
    for operation in [service.request_status(prepared.scope, str(body.target_bot_id)), service.request_edit(prepared.scope, body)]:
        with pytest.raises(HTTPException) as denied:
            await operation
        assert denied.value.status_code == 403
    await runtime.database.stop(other, turn.session_id)
    with pytest.raises((HTTPException, PermissionError)):
        await service.request_edit(prepared.scope, body)
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotPeerRequest)))
