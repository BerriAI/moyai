"""Canonical identity and signed Slack tests; Slack SDK responses are fixtures."""

from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from test_bot_execution import active_bot, authorize
from test_bot_promises import commitment, wake_turn
from test_bot_tasks import edit
from test_product_bot_slack import admitted_product, linked_bot, pytestmark, slack_sdk
from test_product_bot_tasks import outsider

from moyai.bot_contracts import BotCreate
from moyai.bot_promise_contracts import BotPromiseClose
from moyai.bot_task_contracts import BotTaskBoardEdit

__all__ = ["admitted_product", "linked_bot", "pytestmark", "slack_sdk"]


async def test_public_board_members_read_promises_but_cannot_control_bot_commitments(admitted_product):
    product = admitted_product
    bot = (await product.database.bots.create(product.actor, BotCreate(name="Board bot", request_key="public-bot"))).bot
    _, prepared = await active_bot(SimpleNamespace(
        database=product.database, admission=product.database.admission,
    ), product.actor, bot.id)
    _, task, _, _, promise = await commitment(product, product.actor, bot=bot, scope=prepared.scope)
    member = await outsider(product)
    policy = await product.database.bot_tasks.policy(product.actor, bot.id, BotTaskBoardEdit(
        revision=bot.revision, visibility="organization", acknowledge_shared_content=True,
    ))
    service = product.database.bot_promises
    shared, = (await service.listing(member, bot.id)).items
    assert shared.id == promise.id and not shared.can_manage
    body = BotPromiseClose(version=1, request_key="member", state="delivered", note="Board claim")
    with pytest.raises(HTTPException):
        await service.mutate(member, bot.id, body, promise_id=promise.id)
    await edit(product, member, task, status="in_review")
    await service.wakes.step(promise.id, datetime.now(UTC))
    turn = await wake_turn(product, promise)
    assert turn.actor_id == product.actor.id
    assert await authorize(product, turn)
    await product.database.bot_tasks.policy(product.actor, bot.id, BotTaskBoardEdit(
        revision=policy.revision, visibility="private",
    ))
    with pytest.raises(HTTPException):
        await service.listing(member, bot.id)
