"""Canonical recipient lookup and stable edits, using disposable PostgreSQL."""

import os
from types import SimpleNamespace

import pytest
import pytest_asyncio
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import func, select, text, update
from test_bots import create, person
from test_product_authority import admitted_product

from moyai.bot_contracts import BotCreate, BotMemberEdit, BotMemberRemove, BotPermissions
from moyai.bot_models import Bot, BotMembership
from moyai.models import User

__all__ = ["admitted_product"]
postgres = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


@pytest_asyncio.fixture
async def sharing(admitted_product):
    product = admitted_product
    async with product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.users VALUES "
            "('google:recipient','google','reader@example.test','Canonical reader',NULL,'c','u')"
        ))
    bot = (await product.database.bots.create(product.actor, BotCreate(
        name="Share by sign-in", request_key="sharing",
    ))).bot
    return SimpleNamespace(product=product, bots=product.database.bots, bot=bot, target="google:recipient")


def add(revision=1, **changes):
    return BotMemberEdit(**{
        "revision": revision, "username": "reader@example.test",
        "permissions": BotPermissions(can_use=True), "acknowledge_history": True, **changes,
    })


@postgres
async def test_existing_canonical_email_creates_only_native_projection_and_exposes_readable_profiles(sharing):
    f = sharing
    async with f.product.database.sessions() as db:
        assert await db.get(User, f.target) is None
    result = await f.bots.set_member(f.product.actor, f.bot.id, add(username="  READER@example.test  "))
    assert result.member_lookup == "email"
    assert [(m.name, m.username) for m in result.members] == [
        ("Product admin", "admin@example.test"), ("Canonical reader", "reader@example.test"),
    ]
    assert result.members[1].user_id == f.target
    async with f.product.database.sessions() as db:
        projected = await db.get(User, f.target)
        assert projected.username.startswith("product:")
        assert (await db.get(BotMembership, (f.bot.id, f.target))).can_use
        assert await db.scalar(text("SELECT count(*) FROM moyai.users")) == 2
    principal = await f.product.adapter.current(f.target)
    async with f.product.database.sessions() as db:
        reader = await f.product.adapter.read_native_user(db, principal)
    assert (await f.bots.list(reader))[0].id == f.bot.id
    await f.bots.remove_member(f.product.actor, f.bot.id, BotMemberRemove(revision=2, user_id=f.target))
    assert await f.bots.list(reader) == []


@postgres
@pytest.mark.parametrize("identifier", ["user_id", "username"])
async def test_new_member_can_be_selected_by_canonical_id(sharing, identifier):
    f = sharing
    result = await f.bots.set_member(f.product.actor, f.bot.id, BotMemberEdit(
        revision=1, **{identifier: f.target},
        permissions=BotPermissions(can_use=True), acknowledge_history=True,
    ))
    assert result.members[1].user_id == f.target
    principal = await f.product.adapter.current(f.target)
    async with f.product.database.sessions() as db:
        target = await f.product.adapter.read_native_user(db, principal)
    assert (await f.bots.list(target))[0].id == f.bot.id
    # Canonical IDs do not bypass current individual-account eligibility.
    await f.bots.remove_member(f.product.actor, f.bot.id, BotMemberRemove(revision=2, user_id=f.target))
    async with f.product.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == f.target).values(enabled=False))
    with pytest.raises(HTTPException) as denied:
        await f.bots.set_member(f.product.actor, f.bot.id, BotMemberEdit(
            revision=3, **{identifier: f.target},
            permissions=BotPermissions(can_use=True), acknowledge_history=True,
        ))
    assert denied.value.status_code == 422


@postgres
@pytest.mark.parametrize("change", [
    "missing", "ambiguous", "disabled", "source_disabled", "ineligible", "shared", "slack", "unbound", "opaque",
])
async def test_recipient_must_be_one_current_individual_and_errors_do_not_mutate(sharing, change):
    f = sharing
    username = "reader@example.test"
    if change in {"disabled", "opaque"}:
        principal = await f.product.adapter.current(f.target)
        async with f.product.database.sessions.begin() as db:
            user = await f.product.adapter.project_native_user(db, principal)
            if change == "disabled":
                await db.execute(update(User).where(User.id == f.target).values(enabled=False))
            else:
                username = user.username
    else:
        async with f.product.source.begin() as db:
            if change == "missing":
                await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": f.target})
            elif change == "ambiguous":
                await db.execute(text(
                    "INSERT INTO moyai.users VALUES "
                    "('google:duplicate','google','READER@example.test','Other',NULL,'c','u')"
                ))
            elif change == "source_disabled":
                await db.execute(text("ALTER TABLE moyai.users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0"))
                await db.execute(text("UPDATE moyai.users SET disabled=1 WHERE id=:id"), {"id": f.target})
            elif change == "ineligible":
                username = "reader@outside.test"
                await db.execute(text("UPDATE moyai.users SET email=:email WHERE id=:id"), {
                    "email": username, "id": f.target,
                })
            elif change in {"shared", "slack"}:
                await db.execute(text("UPDATE moyai.users SET kind=:kind WHERE id=:id"), {
                    "kind": change, "id": f.target,
                })
            else:
                await db.execute(text(
                    "INSERT INTO moyai.oidc_identities VALUES "
                    "('google','https://accounts.google.com','recipient','changed@example.test',:id,'c')"
                ), {"id": f.target})
    if change == "source_disabled":
        # This case deliberately upgrades the source table after startup.
        # Reconnect as a real schema deployment does.
        await f.product.source.dispose()
        await f.product.database.engine.dispose()
    with pytest.raises(HTTPException) as error:
        await f.bots.set_member(f.product.actor, f.bot.id, add(username=username))
    assert error.value.status_code == 422
    async with f.product.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(BotMembership)) == 0
        assert (await db.get(Bot, f.bot.id)).revision == 1


@postgres
async def test_member_edit_remains_bound_to_id_after_email_reassignment(sharing):
    f = sharing
    await f.bots.set_member(f.product.actor, f.bot.id, add())
    async with f.product.source.begin() as db:
        await db.execute(text("UPDATE moyai.users SET email='renamed@example.test',name='Renamed reader' WHERE id=:id"), {
            "id": f.target,
        })
        await db.execute(text(
            "INSERT INTO moyai.users VALUES "
            "('google:replacement','google','reader@example.test','Different person',NULL,'c','u')"
        ))
    result = await f.bots.set_member(f.product.actor, f.bot.id, BotMemberEdit(
        revision=2, user_id=f.target, permissions=BotPermissions(can_configure=True),
    ))
    assert result.members[1].user_id == f.target
    assert result.members[1].username == "renamed@example.test"
    assert result.members[1].name == "Renamed reader"
    async with f.product.database.sessions() as db:
        assert await db.get(User, "google:replacement") is None
        assert await db.get(BotMembership, (f.bot.id, "google:replacement")) is None
    with pytest.raises(HTTPException) as stale:
        await f.bots.set_member(f.product.actor, f.bot.id, BotMemberEdit(
            revision=2, user_id=f.target, permissions=BotPermissions(can_share=True),
        ))
    assert stale.value.status_code == 409


@postgres
async def test_missing_source_profile_is_not_replaced_with_native_username_and_can_be_removed(sharing):
    f = sharing
    await f.bots.set_member(f.product.actor, f.bot.id, add())
    async with f.product.source.begin() as db:
        await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": f.target})
    result = await f.bots.sharing(f.product.actor, f.bot.id)
    assert result.members[1].name == "Former member" and result.members[1].username == ""
    with pytest.raises(HTTPException) as error:
        await f.bots.set_member(f.product.actor, f.bot.id, BotMemberEdit(
            revision=2, user_id=f.target, permissions=BotPermissions(can_share=True),
        ))
    assert error.value.status_code == 422
    result = await f.bots.remove_member(f.product.actor, f.bot.id, BotMemberRemove(revision=2, user_id=f.target))
    assert len(result.members) == 1


@postgres
async def test_history_ack_and_self_protection_survive_canonical_lookup(sharing):
    f = sharing
    for body, status in [(add(acknowledge_history=False), 409), (add(username="admin@example.test"), 422)]:
        with pytest.raises(HTTPException) as error:
            await f.bots.set_member(f.product.actor, f.bot.id, body)
        assert error.value.status_code == status
    async with f.product.database.sessions() as db:
        assert await db.get(User, f.target) is None  # failed grant rolls projection back
        assert (await db.get(Bot, f.bot.id)).revision == 1


async def test_standalone_keeps_username_lookup_and_id_edit_cannot_add_an_unknown_member(runtime, actor):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    bots = runtime.database.bots
    with pytest.raises(HTTPException) as error:
        await bots.set_member(actor, bot.id, BotMemberEdit(
            revision=1, user_id=member.id, permissions=BotPermissions(can_share=True),
        ))
    assert error.value.status_code == 404
    result = await bots.set_member(actor, bot.id, add(username=member.username))
    assert result.member_lookup == "username" and result.members[1].username == member.username
    result = await bots.set_member(actor, bot.id, BotMemberEdit(
        revision=2, user_id=member.id, permissions=BotPermissions(can_configure=True),
    ))
    assert result.members[1].permissions == BotPermissions(can_configure=True)


@pytest.mark.parametrize("identifiers", [{}, {"user_id": "one", "username": "two"}])
def test_request_requires_exactly_one_recipient_identifier(identifiers):
    with pytest.raises(ValidationError):
        BotMemberEdit(revision=1, permissions=BotPermissions(can_use=True), **identifiers)
