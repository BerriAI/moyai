"""PostgreSQL serializes bot input and child admission without lock inversion."""

import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import func, select
from test_bot_execution import active_bot, share
from test_bot_inbox import waiting
from test_bots import create, person
from test_dispatch_capacity import postgres_database

from moyai.bot_contracts import BotControl
from moyai.bot_execution_models import BotInputReceipt, BotSession, BotTurnAuthority
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.models import Turn

__all__ = ["postgres_database"]


@pytest.mark.parametrize(("bot_limit", "parent_limit", "message"), [
    (2, 1, "This task"),
    (1, 2, "This bot"),
])
async def test_child_capacity_serializes_admission_and_releases_after_stop(
    postgres_database, bot_limit, parent_limit, message,
):
    database, actor = postgres_database
    database.settings.bot_active_child_limit = bot_limit
    database.settings.bot_parent_active_child_limit = parent_limit
    runtime = SimpleNamespace(database=database, admission=database.admission)
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    service = DelegationService(database)
    outcomes = await asyncio.wait_for(asyncio.gather(
        *(service.start(prepared.scope, f"child-{i}", f"assignment {i}") for i in range(2)),
        return_exceptions=True,
    ), timeout=15)
    accepted_index, = [i for i, row in enumerate(outcomes) if isinstance(row, dict)]
    accepted = outcomes[accepted_index]
    rejected = outcomes[1 - accepted_index]
    assert isinstance(rejected, HTTPException) and rejected.status_code == 429 and message in rejected.detail
    assert await service.start(prepared.scope, f"child-{accepted_index}", f"assignment {accepted_index}") == accepted
    async with database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(BotSession).where(BotSession.role == "child")) == 1
    await database.stop(actor, accepted["session_id"])
    replacement = await service.start(prepared.scope, "replacement", "Replacement assignment")
    assert replacement["session_id"] != accepted["session_id"]


async def test_bot_child_limit_counts_other_parents_but_keeps_other_bots_available(postgres_database):
    db, actor = postgres_database
    db.settings.bot_active_child_limit = 1
    runtime = SimpleNamespace(database=db, admission=db.admission)
    source = (await create(runtime, actor)).bot
    _, parent = await active_bot(runtime, actor, source.id)
    service = DelegationService(db)
    child = await service.start(parent.scope, "child", "Child assignment")
    child_turn = await db.claim_next()
    assert child_turn.session_id == child["session_id"]
    nested_parent = await db.admission.prepare(child_turn.id)
    with pytest.raises(HTTPException, match="This bot") as at_capacity:
        await service.start(nested_parent.scope, "nested", "Nested assignment")
    assert at_capacity.value.status_code == 429
    independent = (await create(runtime, actor, key="separate")).bot
    _, other_parent = await active_bot(runtime, actor, independent.id)
    assert (await service.start(other_parent.scope, "child", "Independent assignment"))["session_id"] != child["session_id"]


async def test_last_web_queue_slot_serializes_senders_and_preserves_retries(postgres_database):
    database, owner = postgres_database
    database.settings.bot_web_queue_limit = 2
    database.settings.bot_web_sender_queue_limit = 1
    runtime = SimpleNamespace(database=database)
    bot = (await create(runtime, owner)).bot
    member = await person(runtime)
    await share(runtime, owner, bot, member)
    await database.bot_execution.open(owner, bot.id)
    first = NewMessage(prompt="First", request_key="first")
    original = await database.bot_execution.submit(owner, bot.id, first)
    other = NewMessage(prompt="Second", request_key="second")
    with pytest.raises(HTTPException, match="You have too many") as sender_limit:
        await database.bot_execution.submit(owner, bot.id, other)
    assert sender_limit.value.status_code == 429

    messages = [other, NewMessage(prompt="Third", request_key="third")]
    results = await asyncio.wait_for(asyncio.gather(
        *(database.bot_execution.submit(member, bot.id, message) for message in messages),
        return_exceptions=True,
    ), timeout=15)
    admitted = [turn for turn in results if isinstance(turn, Turn)]
    denied = [error for error in results if isinstance(error, HTTPException)]
    assert len(admitted) == len(denied) == 1
    assert denied[0].status_code == 429 and "queue is full" in denied[0].detail
    assert (await database.bot_execution.submit(owner, bot.id, first)).id == original.id
    async with database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(BotInputReceipt)) == 2

    independent = (await create(runtime, owner, key="independent")).bot
    assert (await database.bot_execution.submit(owner, independent.id, other)).session_id != original.session_id
    assert (await database.claim_next()).id == original.id
    assert (await database.bot_execution.submit(owner, bot.id, other)).id != original.id


async def test_only_one_competing_answer_can_claim_a_parked_question(postgres_database):
    db, actor = postgres_database
    runtime = SimpleNamespace(database=db, admission=db.admission)
    bot = (await create(runtime, actor)).bot
    question, prepared = await active_bot(runtime, actor, bot.id)
    prepared.scope.bot_questions = True
    await waiting(runtime, prepared)
    await db.settle(question.id)
    outcomes = await asyncio.wait_for(asyncio.gather(*(
        db.bot_execution.submit(actor, bot.id, NewMessage(prompt=value, reply_to=question.id, request_key=value))
        for value in ("Blue", "Green")
    ), return_exceptions=True), 15)
    assert sum(isinstance(item, HTTPException) and item.status_code == 409 for item in outcomes) == 1
    accepted, = [item for item in outcomes if isinstance(item, Turn)]
    assert (await db.claim_next()).id == accepted.id
    async with db.sessions() as tx:
        assert await tx.scalar(select(func.count()).select_from(BotInputReceipt).where(
            BotInputReceipt.parent_turn_id == question.id,
        )) == 1


async def test_competing_sender_and_delegation_use_the_same_bot_before_session_lock_order(postgres_database):
    database, actor = postgres_database
    runtime = SimpleNamespace(database=database)
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    parent = await database.bot_execution.submit(actor, bot.id, NewMessage(prompt="Task", request_key="root"))
    await database.claim_next()
    prepared = await database.admission.prepare(parent.id)
    tasks = [
        database.bot_execution.submit(member, bot.id, NewMessage(prompt="Follow up", request_key=f"input-{index}"))
        for index in range(4)
    ]
    tasks.extend(
        DelegationService(database).start(prepared.scope, f"child-{index}", f"Bounded assignment {index}")
        for index in range(4)
    )
    results = await asyncio.wait_for(asyncio.gather(*tasks), 15)
    assert len(results) == 8
    async with database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Turn)) == 9
        assert await db.scalar(select(func.count()).select_from(BotInputReceipt)) == 9
        assert await db.scalar(select(func.count()).select_from(BotTurnAuthority)) == 9
        assert await db.scalar(select(func.count()).select_from(BotSession)) == 5


async def test_concurrent_bot_retries_have_one_durable_receipt(postgres_database):
    database, actor = postgres_database
    bot = (await create(SimpleNamespace(database=database), actor)).bot
    message = NewMessage(prompt="One input", request_key="same")
    turns = await asyncio.wait_for(asyncio.gather(*(
        database.bot_execution.submit(actor, bot.id, message) for _ in range(8)
    )), 15)
    assert len({turn.id for turn in turns}) == 1


async def test_restart_and_input_serialize_without_admitting_work_to_the_retired_chat(postgres_database):
    database, actor = postgres_database
    bot = (await create(SimpleNamespace(database=database), actor)).bot
    old = await database.bot_execution.open(actor, bot.id)
    outcomes = await asyncio.wait_for(asyncio.gather(
        database.bots.control(actor, bot.id, BotControl(revision=1, action="restart")),
        database.bot_execution.submit(actor, bot.id, NewMessage(prompt="Concurrent input", request_key="race"),
                                      session_id=old.id),
        return_exceptions=True,
    ), 15)
    assert not isinstance(outcomes[0], Exception), outcomes[0]
    raced = outcomes[1]
    if isinstance(raced, HTTPException):
        assert raced.status_code == 409
    else:
        assert isinstance(raced, Turn)
        async with database.sessions() as db:
            assert (await db.get(Turn, raced.id)).status == "stopped"
    current = await database.bot_execution.open(actor, bot.id)
    assert current.id != old.id


async def test_bot_work_projects_real_queue_state_and_pages_without_private_checkpoints(postgres_database):
    from moyai.bot_work import list_work

    database, actor = postgres_database
    bot = (await create(SimpleNamespace(database=database), actor)).bot
    parent = await database.bot_execution.submit(actor, bot.id, NewMessage(prompt="Task", request_key="root"))
    page = await list_work(database, actor, bot.id, view="active", before=None, limit=1)
    assert [(row.session_id, row.status) for row in page.items] == [(parent.session_id, "queued")]
    await database.claim_next()
    prepared = await database.admission.prepare(parent.id)
    child = await DelegationService(database).start(prepared.scope, "child", "Bounded work")
    page = await list_work(database, actor, bot.id, view="all", before=None, limit=1)
    assert page.items[0].session_id == child["session_id"] and page.items[0].status == "queued"
    older = await list_work(database, actor, bot.id, view="active", before=page.next_cursor, limit=1)
    assert older.items[0].session_id == parent.session_id and older.next_cursor is None
    assert (await list_work(database, actor, bot.id, view="waiting", before=None, limit=50)).items == []
