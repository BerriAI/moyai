"""Directional grants must not turn a source audience into target members."""

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from test_bot_execution import share
from test_bots import create, person

from moyai.bot_contracts import BotControl, BotDelete
from moyai.bot_deletion import BotDeletionService
from moyai.bot_models import BotMembership
from moyai.bot_peer_contracts import BotPeerAdd
from moyai.bot_peer_models import BotPeerGrant


def grant(source, target, **changes):
    return BotPeerAdd(
        target_bot_id=target.id, revision=source.revision, target_revision=target.revision,
        acknowledge_audience=True,
    ).model_copy(update=changes)


async def test_directional_grants_do_not_add_human_membership_or_direct_reads(runtime, actor):
    bots, peers = runtime.database.bots, runtime.database.bot_peers
    source, target = (await create(runtime, actor, "source")).bot, (await create(runtime, actor, "target")).bot
    member = await person(runtime)
    await share(runtime, actor, source, member)
    source = await bots.read(actor, source.id)
    added = await peers.add(actor, source.id, grant(source, target))
    assert added.source_bot_id == source.id and added.target_bot_id == target.id
    assert added.state == "available" and added.can_revoke
    view = await peers.listing(member, source.id)
    assert [item.target_bot_id for item in view.outgoing] == [target.id]
    assert not view.incoming and not view.can_add and not view.choices
    with pytest.raises(HTTPException) as hidden:
        await bots.read(member, target.id)
    assert hidden.value.status_code == 404
    async with runtime.database.sessions() as db:
        assert await db.get(BotMembership, (target.id, member.id)) is None
    assert [item.id for item in (await peers.listing(actor, target.id)).incoming] == [added.id]


@pytest.mark.parametrize("change", ["no_ack", "stale_source", "stale_target", "self", "other_owner"])
async def test_grant_requires_exact_creator_scope_and_reviewed_revisions(runtime, actor, change):
    peers = runtime.database.bot_peers
    source, target = (await create(runtime, actor, "source")).bot, (await create(runtime, actor, "target")).bot
    if change == "other_owner":
        target = (await create(runtime, await person(runtime), "other")).bot
    body = grant(source, target)
    if change == "no_ack":
        body = body.model_copy(update={"acknowledge_audience": False})
    elif change == "stale_source":
        body = body.model_copy(update={"revision": source.revision + 1})
    elif change == "stale_target":
        body = body.model_copy(update={"target_revision": target.revision + 1})
    elif change == "self":
        body = grant(source, source)
    with pytest.raises(HTTPException):
        await peers.add(actor, source.id, body)
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotPeerGrant)))


@pytest.mark.parametrize("endpoint", ["source", "target"])
async def test_archiving_either_endpoint_retires_both_directions_and_unarchive_does_not_restore(runtime, actor, endpoint):
    bots, peers = runtime.database.bots, runtime.database.bot_peers
    source, target = (await create(runtime, actor, "source")).bot, (await create(runtime, actor, "target")).bot
    first = await peers.add(actor, source.id, grant(source, target))
    source, target = await bots.read(actor, source.id), await bots.read(actor, target.id)
    second = await peers.add(actor, target.id, grant(target, source))
    chosen = await bots.read(actor, source.id if endpoint == "source" else target.id)
    archived = await bots.control(actor, chosen.id, BotControl(revision=chosen.revision, action="archive"))
    await bots.control(actor, chosen.id, BotControl(revision=archived.revision, action="unarchive"))
    async with runtime.database.sessions() as db:
        for item in [first, second]:
            row = await db.get(BotPeerGrant, item.id)
            assert row.revoked and row.revision > item.revision
    assert not (await peers.listing(actor, source.id)).outgoing
    assert not (await peers.listing(actor, target.id)).outgoing


async def test_revocation_preserves_identity_and_regrant_cannot_revive_old_revision(runtime, actor):
    bots, peers = runtime.database.bots, runtime.database.bot_peers
    source, target = (await create(runtime, actor, "source")).bot, (await create(runtime, actor, "target")).bot
    first = await peers.add(actor, source.id, grant(source, target))
    revoked = await peers.revoke(actor, target.id, first.id, first.revision)
    assert revoked.revoked and revoked.revision == 2
    source, target = await bots.read(actor, source.id), await bots.read(actor, target.id)
    second = await peers.add(actor, source.id, grant(source, target))
    assert second.id == first.id and second.revision == 3
    with pytest.raises(HTTPException) as stale:
        await peers.revoke(actor, source.id, first.id, first.revision)
    assert stale.value.status_code == 409


async def test_deletion_revokes_peer_access_before_data_cleanup(runtime, actor):
    bots, peers = runtime.database.bots, runtime.database.bot_peers
    source, target = (await create(runtime, actor, "source")).bot, (await create(runtime, actor, "target")).bot
    first = await peers.add(actor, source.id, grant(source, target))
    target = await bots.read(actor, target.id)
    await BotDeletionService(runtime).request(actor, target.id, BotDelete(
        revision=target.revision, request_key="delete-peer-target", confirm_name=target.name,
    ))
    async with runtime.database.sessions() as db:
        row = await db.get(BotPeerGrant, first.id)
        assert row.revoked and row.revision > first.revision


async def test_http_peer_controls_match_domain_contract_and_require_explicit_acknowledgment(runtime, actor):
    from test_application_boundaries import sign_in

    peers = runtime.database.bot_peers
    source, target = (await create(runtime, actor, "source")).bot, (await create(runtime, actor, "target")).bot
    async with sign_in(runtime) as client:
        path = f"/api/bots/{source.id}/peers"
        response = await client.get(path)
        assert response.status_code == 200 and response.headers["Cache-Control"] == "no-store"
        assert response.json() == (await peers.listing(actor, source.id)).model_dump(mode="json")
        body = grant(source, target).model_dump(mode="json")
        assert (await client.post(path, json={**body, "acknowledge_audience": False})).status_code == 409
        response = await client.post(path, json=body)
        assert response.status_code == 200
        row = response.json()
        incoming = (await client.get(f"/api/bots/{target.id}/peers")).json()
        assert incoming["incoming"] == [row]
        assert (await client.put(path + f"/{row['id']}/revoke", json={"revision": row["revision"]})).status_code == 200
        assert (await client.get(path)).json()["outgoing"] == []


async def test_peer_limit_and_choice_search_are_bounded(runtime, actor, monkeypatch):
    import moyai.bot_peers as module

    monkeypatch.setattr(module, "PEER_LIMIT", 2)
    bots, peers = runtime.database.bots, runtime.database.bot_peers
    source = (await create(runtime, actor, "source")).bot
    targets = [(await create(runtime, actor, f"target-{index}")).bot for index in range(4)]
    first = await peers.listing(actor, source.id)
    assert len(first.choices) == 2 and first.choices_truncated
    assert (await peers.listing(actor, source.id, query="nonexistent")).choices == []
    for target in targets[:2]:
        await peers.add(actor, source.id, grant(await bots.read(actor, source.id), target))
    assert not (await peers.listing(actor, source.id)).can_add
    with pytest.raises(HTTPException) as full:
        await peers.add(actor, source.id, grant(await bots.read(actor, source.id), targets[2]))
    assert full.value.status_code == 409
