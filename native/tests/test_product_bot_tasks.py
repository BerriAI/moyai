"""Organization board metadata never grants conversation or execution access."""

from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import text
from test_product_authority import admitted_product, pytestmark

from moyai.bot_contracts import BotCreate
from moyai.bot_task_contracts import BotTaskBoardEdit, BotTaskClaim, BotTaskCreate, BotTaskEdit

__all__ = ["admitted_product", "pytestmark"]


async def outsider(product):
    identity = "google:" + uuid4().hex
    async with product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.users VALUES (:id,'google',:email,'Board member',NULL,'c','u')"
        ), {"id": identity, "email": uuid4().hex + "@example.test"})
    principal = await product.adapter.current(identity)
    async with product.database.sessions.begin() as db:
        return await product.adapter.project_native_user(db, principal)


async def test_public_board_access_stays_separate_and_revocation_hides_retries(admitted_product):
    product = admitted_product
    database, actor = product.database, product.actor
    bot = (await database.bots.create(actor, BotCreate(name="Release helper", request_key="bot"))).bot
    session = await database.bot_execution.open(actor, bot.id)
    tasks = database.bot_tasks
    task = await tasks.mutate(actor, bot.id, "create", BotTaskCreate(
        title="Check release", description="Deliberate board context", request_key="task",
    ))
    task = await tasks.mutate(actor, bot.id, "claim", BotTaskClaim(
        version=task.version, request_key="claim", session_id=session.id,
    ), task_id=task.id)
    member = await outsider(product)
    assert not (await tasks.boards(member)).items
    with pytest.raises(HTTPException):
        await tasks.policy(actor, bot.id, BotTaskBoardEdit(revision=1, visibility="organization"))
    policy = await tasks.policy(actor, bot.id, BotTaskBoardEdit(
        revision=1, visibility="organization", acknowledge_shared_content=True,
    ))
    public = await tasks.read(member, bot.id, task.id)
    assert public.claimed and public.session_id is None
    board, = (await tasks.boards(member)).items
    assert board.can_edit and not board.can_open_bot and not board.can_share
    update = BotTaskEdit(version=task.version, request_key="member-note", description="Reviewed public context")
    edited = await tasks.mutate(member, bot.id, "update", update, task_id=task.id)
    assert edited.description == "Reviewed public context"
    with pytest.raises(HTTPException):
        await database.bot_execution.open(member, bot.id)
    with pytest.raises(HTTPException):
        await tasks.mutate(member, bot.id, "claim", BotTaskClaim(
            version=edited.version, request_key="claim-member", session_id=session.id,
        ), task_id=task.id)
    with pytest.raises(HTTPException):
        await tasks.policy(member, bot.id, BotTaskBoardEdit(revision=policy.revision, visibility="private"))
    await tasks.policy(actor, bot.id, BotTaskBoardEdit(revision=policy.revision, visibility="private"))
    assert not (await tasks.boards(member)).items
    with pytest.raises(HTTPException):
        await tasks.mutate(member, bot.id, "update", update, task_id=task.id)
    assert (await tasks.read(actor, bot.id, task.id)).description == "Reviewed public context"
