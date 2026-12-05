"""Canonical individual assignment uses the existing organization authority fence."""

from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select, text, update
from test_product_authority import admitted_product, pytestmark
from test_product_bot_tasks import outsider

from moyai.bot_contracts import BotCreate
from moyai.bot_models import BotMembership
from moyai.bot_task_contracts import BotTaskBoardEdit, BotTaskCreate, BotTaskEdit
from moyai.models import User

__all__ = ["admitted_product", "pytestmark"]


async def test_assignee_projects_exact_identity_without_granting_private_board_access(admitted_product):
    product = admitted_product
    database, actor = product.database, product.actor
    bot = (await database.bots.create(actor, BotCreate(name="Helper", request_key="bot"))).bot
    target = "google:" + uuid4().hex
    email = uuid4().hex + "@example.test"
    async with product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.users VALUES (:id,'google',:email,'Canonical name',NULL,'c','u')"
        ), {"id": target, "email": email})
    task = await database.bot_tasks.mutate(actor, bot.id, "create", BotTaskCreate(
        title="Assigned", request_key="assign", assignee={"username": email.upper()},
    ))
    assert task.assignee.user_id == target and task.assignee.name == "Canonical name"
    async with database.sessions() as db:
        person = await db.get(User, target)
        assert person is not None
        assert not list(await db.scalars(select(BotMembership)))
    for action in (
        database.bot_tasks.read(person, bot.id, task.id),
        database.bot_execution.open(person, bot.id),
    ):
        with pytest.raises(HTTPException):
            await action
    assigned_to_owner = await database.bot_tasks.mutate(actor, bot.id, "update", BotTaskEdit(
        version=task.version, request_key="self", assignee={"user_id": actor.id},
    ), task_id=task.id)
    assert assigned_to_owner.assignee.user_id == product.user_id and len(product.user_id) > 200
    assert (await database.bot_tasks.listing(actor, bot.id, assigned_to="me")).items == [assigned_to_owner]
    assert (await database.bot_tasks.listing(actor, bot.id)).board.assignee_lookup == "email"


async def test_board_editor_can_record_responsibility_without_bot_access(admitted_product):
    product = admitted_product
    database, actor = product.database, product.actor
    member = await outsider(product)
    bot = (await database.bots.create(actor, BotCreate(name="Helper", request_key="bot"))).bot
    await database.bot_tasks.policy(actor, bot.id, BotTaskBoardEdit(
        revision=1, visibility="organization", acknowledge_shared_content=True,
    ))
    task = await database.bot_tasks.mutate(member, bot.id, "create", BotTaskCreate(
        title="Mine", request_key="assign", assignee={"user_id": member.id},
    ))
    assert (await database.bot_tasks.listing(member, bot.id, assigned_to="me")).items == [task]
    assert (await database.bot_tasks.listing(actor, bot.id, assigned_to="me")).items == []
    with pytest.raises(HTTPException):
        await database.bot_execution.open(member, bot.id)


@pytest.mark.parametrize("change", ["ambiguous", "disabled", "ineligible", "shared", "removed"])
async def test_invalid_canonical_people_fail_closed_and_preserve_current_assignment(admitted_product, change):
    product = admitted_product
    database, actor = product.database, product.actor
    member = await outsider(product)
    bot = (await database.bots.create(actor, BotCreate(name="Helper", request_key="bot"))).bot
    task = await database.bot_tasks.mutate(actor, bot.id, "create", BotTaskCreate(
        title="Assigned", request_key="assign", assignee={"user_id": member.id},
    ))
    if change == "disabled":
        async with database.sessions.begin() as db:
            await db.execute(update(User).where(User.id == member.id).values(enabled=False))
    else:
        async with product.source.begin() as db:
            if change == "ambiguous":
                email = await db.scalar(text("SELECT email FROM moyai.users WHERE id=:id"), {"id": member.id})
                await db.execute(text(
                    "INSERT INTO moyai.users VALUES (:id,'google',:email,'Duplicate',NULL,'c','u')"
                ), {"id": "google:" + uuid4().hex, "email": email})
            elif change == "ineligible":
                await db.execute(text("UPDATE moyai.users SET email='person@other.test' WHERE id=:id"), {"id": member.id})
            elif change == "shared":
                await db.execute(text("UPDATE moyai.users SET kind='shared' WHERE id=:id"), {"id": member.id})
            else:
                await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": member.id})
    lookup = {"username": email} if change == "ambiguous" else {"user_id": member.id}
    with pytest.raises(HTTPException) as rejected:
        await database.bot_tasks.mutate(actor, bot.id, "update", BotTaskEdit(
            version=task.version, request_key="again", assignee=lookup,
        ), task_id=task.id)
    assert rejected.value.status_code == 422
    current = await database.bot_tasks.read(actor, bot.id, task.id)
    assert current.version == task.version and current.assignee.user_id == member.id
    if change in {"removed", "shared"}:
        assert current.assignee.name == "Former member"
