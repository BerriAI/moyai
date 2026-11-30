"""Bot administration boundaries. Live application proof is recorded separately."""

import asyncio
import json

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import select, update

from moyai.bot_contracts import (
    BotControl,
    BotCreate,
    BotEdit,
    BotMemberEdit,
    BotMemberRemove,
    BotPermissions,
)
from moyai.bot_models import Bot, BotChange, BotMembership
from moyai.models import Session, User


async def person(runtime, name="member", role="member"):
    async with runtime.database.sessions.begin() as db:
        user = User(username=name, display_name=name.title(), password="unused", role=role)
        db.add(user)
        await db.flush()
        return user


async def create(runtime, actor, key="one"):
    return await runtime.database.bots.create(actor, BotCreate(
        request_key=key, name="Release helper", description="Follow releases", instructions="Ask before publishing.",
    ))


def edit_body(settings, **changes):
    return BotEdit(
        revision=settings.bot.revision, name=settings.bot.name, description=settings.bot.description,
        avatar=settings.bot.avatar, instructions=settings.instructions,
    ).model_copy(update=changes)


async def test_two_bots_are_distinct_private_and_creation_retries_are_stable(runtime, actor):
    bots = runtime.database.bots
    first, second = await create(runtime, actor), await create(runtime, actor, "two")
    assert first.bot.id != second.bot.id
    assert {row.id for row in await bots.list(actor)} == {first.bot.id, second.bot.id}
    assert not first.bot.shared and first.bot.permissions.can_use
    renamed = await bots.edit(actor, first.bot.id, edit_body(first, name="Release captain"))
    assert (await create(runtime, actor)).bot.name == "Release captain"
    assert renamed.bot.revision == 2
    with pytest.raises(HTTPException) as reused:
        await bots.create(actor, BotCreate(request_key="one", name="Different bot"))
    assert reused.value.status_code == 409
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(Session)))  # no creator-impersonating conversation
        row = await db.get(Bot, first.bot.id)
        assert "Ask before publishing" not in row.instructions
        evidence = await db.get(BotChange, (first.bot.id, 2))
        assert evidence.actor_id == actor.id
        assert "Release captain" not in evidence.detail
        assert json.loads(runtime.security.unseal(evidence.detail))["name"] == "Release captain"


async def test_concurrent_creation_retries_return_one_identity(runtime, actor):
    results = await asyncio.gather(*(create(runtime, actor) for _ in range(3)))
    assert len({result.bot.id for result in results}) == 1


async def test_private_bots_are_hidden_even_from_other_administrators(runtime, actor):
    bots = runtime.database.bots
    bot = (await create(runtime, actor)).bot
    outsider = await person(runtime, "other-admin", role="admin")
    assert await bots.list(outsider) == []
    for action in (bots.read, bots.settings, bots.sharing):
        with pytest.raises(HTTPException) as hidden:
            await action(outsider, bot.id)
        assert hidden.value.status_code == 404


@pytest.mark.parametrize("permission", ["use", "configure", "share"])
async def test_permissions_are_independent_and_revocation_is_immediate(runtime, actor, permission):
    bots = runtime.database.bots
    settings = await create(runtime, actor)
    member = await person(runtime)
    permissions = BotPermissions.model_validate({f"can_{permission}": True})
    shared = await bots.set_member(actor, settings.bot.id, BotMemberEdit(
        revision=1, username=member.username, permissions=permissions, acknowledge_history=True,
    ))
    assert shared.revision == 2
    assert (await bots.list(member))[0].permissions == permissions
    async with runtime.database.sessions.begin() as db:
        for required in ("use", "configure", "share"):
            if required == permission:
                await bots.require(db, member, settings.bot.id, required)
            else:
                with pytest.raises(HTTPException) as denied:
                    await bots.require(db, member, settings.bot.id, required)
                assert denied.value.status_code == 403
    # Configure-only members cannot change access; share-only members cannot
    # read the instructions or alter the bot's state.
    if permission != "configure":
        with pytest.raises(HTTPException):
            await bots.settings(member, settings.bot.id)
    if permission != "share":
        with pytest.raises(HTTPException):
            await bots.sharing(member, settings.bot.id)
    await bots.remove_member(actor, settings.bot.id, BotMemberRemove(revision=2, user_id=member.id))
    assert await bots.list(member) == []
    with pytest.raises(HTTPException) as gone:
        await bots.read(member, settings.bot.id)
    assert gone.value.status_code == 404


async def test_sharing_requires_history_ack_and_stale_edits_cannot_restore_revoked_access(runtime, actor):
    bots = runtime.database.bots
    settings = await create(runtime, actor)
    member = await person(runtime)
    change = BotMemberEdit(revision=1, username=member.username, permissions=BotPermissions(can_use=True))
    with pytest.raises(HTTPException):
        await bots.set_member(actor, settings.bot.id, change)
    async with runtime.database.sessions() as db:
        assert await db.get(BotMembership, (settings.bot.id, member.id)) is None
        assert (await db.get(Bot, settings.bot.id)).revision == 1
    await bots.set_member(actor, settings.bot.id, change.model_copy(update={"acknowledge_history": True}))
    with pytest.raises(HTTPException) as stale:
        await bots.edit(actor, settings.bot.id, edit_body(settings, name="Stale settings"))
    assert stale.value.status_code == 409
    await bots.remove_member(actor, settings.bot.id, BotMemberRemove(revision=2, user_id=member.id))
    with pytest.raises(HTTPException) as stale:
        await bots.set_member(actor, settings.bot.id, change.model_copy(update={"acknowledge_history": True}))
    assert stale.value.status_code == 409
    assert await bots.list(member) == []


async def test_creator_cannot_be_removed_and_sharer_cannot_promote_self(runtime, actor):
    bots = runtime.database.bots
    settings = await create(runtime, actor)
    sharer = await person(runtime)
    await bots.set_member(actor, settings.bot.id, BotMemberEdit(
        revision=1, username=sharer.username, permissions=BotPermissions(can_share=True),
    ))
    for target in (actor, sharer):
        with pytest.raises(HTTPException) as denied:
            await bots.set_member(sharer, settings.bot.id, BotMemberEdit(
                revision=2, username=target.username,
                permissions=BotPermissions(can_use=True), acknowledge_history=True,
            ))
        assert denied.value.status_code == 422
        with pytest.raises(HTTPException):
            await bots.remove_member(sharer, settings.bot.id, BotMemberRemove(revision=2, user_id=target.id))


async def test_archive_retains_identity_and_unarchive_requires_explicit_resume(runtime, actor):
    bots = runtime.database.bots
    bot = (await create(runtime, actor)).bot
    for action, state in (("pause", "paused"), ("resume", "active"), ("archive", "archived"), ("unarchive", "paused")):
        bot = await bots.control(actor, bot.id, BotControl(revision=bot.revision, action=action))
        assert bot.state == state
        assert len(await bots.list(actor, archived=True)) == int(state == "archived")
        assert len(await bots.list(actor)) == int(state != "archived")
    async with runtime.database.sessions() as db:
        assert (await db.get(Bot, bot.id)).authority_revision == 5
    assert (await bots.settings(actor, bot.id)).instructions == "Ask before publishing."


async def test_configure_does_not_grant_creator_lifecycle_controls(runtime, actor):
    bots = runtime.database.bots
    bot = (await create(runtime, actor)).bot
    maintainer = await person(runtime)
    await bots.set_member(actor, bot.id, BotMemberEdit(
        revision=1, username=maintainer.username, permissions=BotPermissions(can_configure=True),
    ))
    assert not (await bots.read(maintainer, bot.id)).can_archive
    with pytest.raises(HTTPException) as denied:
        await bots.control(maintainer, bot.id, BotControl(revision=2, action="archive"))
    assert denied.value.status_code == 403
    assert (await bots.control(maintainer, bot.id, BotControl(revision=2, action="pause"))).state == "paused"
    await bots.control(actor, bot.id, BotControl(revision=3, action="archive"))
    with pytest.raises(HTTPException) as denied:
        await bots.control(maintainer, bot.id, BotControl(revision=4, action="unarchive"))
    assert denied.value.status_code == 403


async def test_disabled_or_stale_actor_cannot_read_or_create_bots(runtime, actor):
    bots = runtime.database.bots
    bot = (await create(runtime, actor)).bot
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == actor.id).values(auth_version=User.auth_version + 1))
    for operation in (bots.list(actor), bots.read(actor, bot.id), create(runtime, actor, "revoked")):
        with pytest.raises(HTTPException) as revoked:
            await operation
        assert revoked.value.status_code == 401


def test_bot_contracts_reject_empty_names_unknown_fields_and_empty_permissions():
    with pytest.raises(ValidationError):
        BotCreate(request_key="one", name="  ")
    with pytest.raises(ValidationError):
        BotCreate(request_key="one", name="Helper", owner_id="another-user")
    with pytest.raises(ValidationError):
        BotMemberEdit(revision=1, username="member", permissions=BotPermissions())
