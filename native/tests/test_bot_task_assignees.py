"""Human responsibility never implies bot access, execution, or a notification."""

import asyncio

import pytest
from fastapi import HTTPException
from sqlalchemy import func, select, update
from test_application_boundaries import sign_in
from test_bot_tasks import edit, ticket
from test_bots import create, person

from moyai.bot_contracts import BotDelete
from moyai.bot_deletion import BotDeletionService
from moyai.bot_models import BotMembership
from moyai.bot_task_contracts import BotTaskClaim, BotTaskMutation
from moyai.bot_task_models import BotTaskAssignee, BotTaskChange
from moyai.models import Session, User


async def test_assignment_self_unassignment_and_filters_are_independent_of_claims(runtime, actor):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    mine = await ticket(runtime, actor, bot.id, "mine", assignee={"user_id": actor.id})
    theirs = await ticket(runtime, actor, bot.id, "theirs", assignee={"username": member.username})
    free = await ticket(runtime, actor, bot.id, "free")
    assert mine.assignee.user_id == actor.id and theirs.assignee.name == member.display_name
    assert not mine.claimed and not theirs.claimed
    assert [row.id for row in (await runtime.database.bot_tasks.listing(
        actor, bot.id, assigned_to="me",
    )).items] == [mine.id]
    assert [row.id for row in (await runtime.database.bot_tasks.listing(
        actor, bot.id, assigned_to=member.id,
    )).items] == [theirs.id]
    assert [row.id for row in (await runtime.database.bot_tasks.listing(
        actor, bot.id, unassigned=True,
    )).items] == [free.id]
    assert (await runtime.database.bot_tasks.listing(actor, bot.id, assigned_to="unknown")).items == []
    with pytest.raises(HTTPException) as conflict:
        await runtime.database.bot_tasks.listing(actor, bot.id, assigned_to="me", unassigned=True)
    assert conflict.value.status_code == 422
    unrelated = await edit(runtime, actor, theirs, description="Still their responsibility.")
    assert unrelated.assignee == theirs.assignee
    session = await runtime.database.bot_execution.open(actor, bot.id)
    claimed = await runtime.database.bot_tasks.mutate(actor, bot.id, "claim", BotTaskClaim(
        version=unrelated.version, request_key="claim", session_id=session.id,
    ), task_id=theirs.id)
    cleared = await edit(runtime, actor, claimed, "clear", assignee=None)
    assert cleared.assignee is None and cleared.session_id == session.id and cleared.claimed
    reassigned = await edit(runtime, actor, cleared, "self", assignee={"user_id": actor.id})
    released = await runtime.database.bot_tasks.mutate(actor, bot.id, "release", BotTaskMutation(
        version=reassigned.version, request_key="release",
    ), task_id=theirs.id)
    assert released.assignee == mine.assignee and not released.claimed


async def test_assignment_grants_no_access_and_stays_inside_its_bot(runtime, actor):
    bot = (await create(runtime, actor)).bot
    other = (await create(runtime, actor, "other")).bot
    member = await person(runtime)
    task = await ticket(runtime, actor, bot.id, assignee={"user_id": member.id})
    for action in (
        runtime.database.bot_tasks.read(member, bot.id, task.id),
        runtime.database.bot_execution.open(member, bot.id),
        runtime.database.bot_tasks.read(actor, other.id, task.id),
    ):
        with pytest.raises(HTTPException) as denied:
            await action
        assert denied.value.status_code == 404
    assert (await runtime.database.bot_tasks.boards(member)).items == []
    assert (await runtime.database.bot_tasks.listing(actor, other.id, assigned_to=member.id)).items == []
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Session)) == 0
        assert await db.scalar(select(func.count()).select_from(BotMembership)) == 0


async def test_concurrent_assignment_retry_and_stale_clear_are_atomic(runtime, actor):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    tasks = await asyncio.gather(*(ticket(
        runtime, actor, bot.id, assignee={"user_id": member.id},
    ) for _ in range(3)))
    assert tasks[0] == tasks[1] == tasks[2]
    first = tasks[0]
    changes = await asyncio.gather(
        edit(runtime, actor, first, "self", assignee={"user_id": actor.id}),
        edit(runtime, actor, first, "clear", assignee=None),
        return_exceptions=True,
    )
    assert sum(isinstance(item, HTTPException) and item.status_code == 409 for item in changes) == 1
    winner = next(item for item in changes if not isinstance(item, Exception))
    body = {"user_id": winner.assignee.user_id} if winner.assignee else None
    key = "self" if winner.assignee else "clear"
    assert await edit(runtime, actor, first, key, assignee=body) == winner
    with pytest.raises(HTTPException) as reuse:
        await edit(runtime, actor, first, key, assignee={"user_id": member.id})
    assert reuse.value.status_code == 409
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(BotTaskChange)) == 2


@pytest.mark.parametrize("target", ["missing", "disabled", "slack:external", "shared:password:admin"])
async def test_new_assignment_rejects_ineligible_people_without_consuming_ticket_number(runtime, actor, target):
    bot = (await create(runtime, actor)).bot
    if target != "missing":
        async with runtime.database.sessions.begin() as db:
            db.add(User(id=target, username=target, display_name=target, password="unused", enabled=target != "disabled"))
    with pytest.raises(HTTPException) as rejected:
        await ticket(runtime, actor, bot.id, assignee={"user_id": target})
    assert rejected.value.status_code == 422
    assert (await ticket(runtime, actor, bot.id, "valid")).key == "TASK-1"


async def test_disabling_person_retains_history_but_forbids_new_assignment(runtime, actor):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    task = await ticket(runtime, actor, bot.id, assignee={"user_id": member.id})
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == member.id).values(enabled=False))
    assert (await runtime.database.bot_tasks.read(actor, bot.id, task.id)).assignee == task.assignee
    assert (await edit(runtime, actor, task, description="Historical responsibility")).assignee == task.assignee
    with pytest.raises(HTTPException):
        await ticket(runtime, actor, bot.id, "new", assignee={"user_id": member.id})


async def test_bot_deletion_removes_assignments(runtime, actor):
    bot = (await create(runtime, actor)).bot
    task = await ticket(runtime, actor, bot.id, assignee={"user_id": actor.id})
    service = BotDeletionService(runtime)
    await service.request(actor, bot.id, BotDelete(
        revision=bot.revision, request_key="erase-board", confirm_name=bot.name,
    ))
    assert await service.finish(bot.id)
    async with runtime.database.sessions() as db:
        assert await db.get(BotTaskAssignee, task.id) is None


async def test_http_assignee_contract_filters_and_explicit_null(runtime, actor):
    bot = (await create(runtime, actor)).bot
    async with sign_in(runtime) as client:
        path = f"/api/bots/{bot.id}/tasks"
        for assignment in ({}, {"user_id": actor.id, "username": actor.username}, {"user_id": ""}):
            assert (await client.post(path, json={
                "title": "Invalid person", "request_key": "invalid", "assignee": assignment,
            })).status_code == 422
        created = await client.post(path, json={
            "title": "Assigned ticket", "request_key": "create", "assignee": {"user_id": actor.id},
        })
        assert created.status_code == 200, created.text
        task = created.json()
        assert task["assignee"] == {"user_id": actor.id, "name": actor.display_name}
        listed = await client.get(path, params={"assigned_to": "me"})
        assert listed.json()["items"] == [task]
        assert listed.json()["board"]["assignee_lookup"] == "username"
        assert (await client.get(path, params={"unassigned": "true"})).json()["items"] == []
        assert (await client.get(path, params={"unassigned": "true", "assigned_to": "me"})).status_code == 422
        cleared = await client.patch(path + "/" + task["id"], json={
            "version": task["version"], "request_key": "clear", "assignee": None,
        })
        assert cleared.status_code == 200, cleared.text
        assert cleared.json()["assignee"] is None
        assert (await client.get(path, params={"unassigned": "true"})).json()["items"] == [cleared.json()]
