"""Durable ticket metadata is separate from execution and conversation access."""

import asyncio
import json
from dataclasses import replace
from uuid import UUID

import pytest
from fastapi import HTTPException
from sqlalchemy import func, select, update
from test_application_boundaries import sign_in
from test_bot_execution import active_bot, share
from test_bot_restart import restart
from test_bots import create, person

from moyai.bot_contracts import BotDelete, BotMemberRemove
from moyai.bot_deletion import BotDeletionService
from moyai.bot_task_contracts import (
    BotTaskAssignment,
    BotTaskBoardEdit,
    BotTaskClaim,
    BotTaskCreate,
    BotTaskEdit,
    BotTaskMutation,
)
from moyai.bot_task_models import BotTask, BotTaskChange
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.models import Session, User


async def ticket(runtime, actor, bot_id, key="ticket", **fields):
    return await runtime.database.bot_tasks.mutate(actor, bot_id, "create", BotTaskCreate(
        request_key=key, title=fields.pop("title", "Check release evidence"), **fields,
    ))


async def edit(runtime, actor, task, key="edit", **fields):
    return await runtime.database.bot_tasks.mutate(actor, task.bot_id, "update", BotTaskEdit(
        request_key=key, version=task.version, **fields,
    ), task_id=task.id)


async def test_task_identity_survives_restart_and_retries_are_atomic(runtime, actor):
    bot = (await create(runtime, actor)).bot
    rows = await asyncio.gather(*(ticket(
        runtime, actor, bot.id, description="Private note", tags=["release"],
    ) for _ in range(3)))
    first = rows[0]
    assert all(row == first for row in rows)
    assert first.key == "TASK-1" and first.version == 1
    await runtime.database.bot_execution.open(actor, bot.id)
    await restart(runtime, actor, bot.id)
    assert await runtime.database.bot_tasks.read(actor, bot.id, first.id) == first
    assert (await ticket(runtime, actor, bot.id, "second")).key == "TASK-2"
    other = (await create(runtime, actor, "other")).bot
    assert (await ticket(runtime, actor, other.id)).key == "TASK-1"
    async with runtime.database.sessions() as db:
        row = await db.get(BotTask, first.id)
        assert "Private note" not in row.description and "release" not in row.tags
        evidence = (await db.scalars(select(BotTaskChange).where(BotTaskChange.task_id == first.id))).one()
        assert json.loads(runtime.security.unseal(evidence.detail))["description"] == "Private note"


async def test_stale_updates_and_reused_request_keys_cannot_overwrite_work(runtime, actor):
    bot = (await create(runtime, actor)).bot
    task = await ticket(runtime, actor, bot.id)
    changed = await edit(runtime, actor, task, description="Evidence checked", status="in_review")
    assert changed.version == 2
    assert await edit(runtime, actor, task, description="Evidence checked", status="in_review") == changed
    for attempt in (
        ticket(runtime, actor, bot.id, title="Different intent"),
        edit(runtime, actor, task, key="another", status="canceled"),
        edit(runtime, actor, task, status="complete"),
    ):
        with pytest.raises(HTTPException) as stale:
            await attempt
        assert stale.value.status_code == 409
    await edit(runtime, actor, changed, key="later", status="complete")
    with pytest.raises(HTTPException):
        await edit(runtime, actor, task, description="Evidence checked", status="in_review")
    assert (await runtime.database.bot_tasks.read(actor, bot.id, task.id)).status == "complete"


async def test_concurrent_editors_have_one_winner(runtime, actor):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    task = await ticket(runtime, actor, bot.id)
    results = await asyncio.gather(
        edit(runtime, actor, task, "first", status="in_review"),
        edit(runtime, member, task, "second", status="complete"),
        return_exceptions=True,
    )
    assert sum(isinstance(result, HTTPException) and result.status_code == 409 for result in results) == 1
    assert (await runtime.database.bot_tasks.read(actor, bot.id, task.id)).version == 2


async def test_private_board_access_is_revocable_and_does_not_cross_bots(runtime, actor):
    first, second = (await create(runtime, actor)).bot, (await create(runtime, actor, "second")).bot
    member = await person(runtime)
    task = await ticket(runtime, actor, first.id)
    assert (await runtime.database.bot_tasks.boards(member)).items == []
    with pytest.raises(HTTPException):
        await runtime.database.bot_tasks.read(member, first.id, task.id)
    await share(runtime, actor, first, member)
    assert (await runtime.database.bot_tasks.read(member, first.id, task.id)).id == task.id
    with pytest.raises(HTTPException):
        await runtime.database.bot_tasks.read(member, second.id, task.id)
    await runtime.database.bots.remove_member(actor, first.id, BotMemberRemove(revision=2, user_id=member.id))
    with pytest.raises(HTTPException):
        await runtime.database.bot_tasks.mutate(member, first.id, "delete", BotTaskMutation(
            version=1, request_key="delete",
        ), task_id=task.id)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == actor.id).values(auth_version=User.auth_version + 1))
    with pytest.raises(HTTPException):
        await runtime.database.bot_tasks.listing(actor, first.id)


async def test_dependencies_reject_cycles_foreign_targets_and_block_claims(runtime, actor):
    bot = (await create(runtime, actor)).bot
    a = await ticket(runtime, actor, bot.id, "a")
    b = await ticket(runtime, actor, bot.id, "b", depends_on=[a.id])
    c = await ticket(runtime, actor, bot.id, "c", depends_on=[b.id])
    assert c.blocked_by == [b.id]
    with pytest.raises(HTTPException) as cyclic:
        await edit(runtime, actor, a, depends_on=[c.id])
    assert cyclic.value.status_code == 409
    foreign = (await create(runtime, actor, "foreign")).bot
    d = await ticket(runtime, actor, foreign.id)
    for dependencies in ([d.id], [a.id]):
        with pytest.raises(HTTPException):
            await edit(runtime, actor, a, depends_on=dependencies)
    session = await runtime.database.bot_execution.open(actor, bot.id)
    claim = BotTaskClaim(version=1, request_key="claim", session_id=session.id)
    with pytest.raises(HTTPException):
        await runtime.database.bot_tasks.mutate(actor, bot.id, "claim", claim, task_id=b.id)
    await edit(runtime, actor, a, "complete-a", status="complete")
    claimed = await runtime.database.bot_tasks.mutate(actor, bot.id, "claim", claim, task_id=b.id)
    assert claimed.session_id == session.id and claimed.status == "working"
    assert claimed.blocked_by == []


async def test_dispatch_is_atomic_idempotent_and_children_are_assignment_scoped(runtime, actor):
    bot = (await create(runtime, actor)).bot
    task = await ticket(runtime, actor, bot.id)
    other = await ticket(runtime, actor, bot.id, "unrelated")
    _, prepared = await active_bot(runtime, actor, bot.id)
    service = DelegationService(runtime.database)
    assignment = BotTaskAssignment(task_id=task.id, version=1)
    child = await service.start(prepared.scope, "dispatch", "Check the release.", assignment=assignment)
    assert await service.start(prepared.scope, "dispatch", "Check the release.", assignment=assignment) == child
    claimed = await runtime.database.bot_tasks.read(actor, bot.id, task.id)
    assert claimed.version == 2 and claimed.session_id == child["session_id"]
    with pytest.raises(ValueError):
        await service.start(prepared.scope, "dispatch", "Check the release.", assignment=BotTaskAssignment(
            task_id=other.id, version=1,
        ))
    async with runtime.database.sessions() as db:
        count = await db.scalar(select(func.count()).select_from(Session))
    with pytest.raises(HTTPException):
        await service.start(prepared.scope, "another-dispatch", "Check again.", assignment=assignment)
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Session)) == count
    turn = await runtime.database.claim_next()
    child_run = await runtime.admission.prepare(turn.id)
    assert "Assigned board ticket TASK-1" in child_run.prompt
    board = await runtime.database.bot_tasks.listing(None, bot.id, scope=child_run.scope)
    assert [row.id for row in board.items] == [task.id]
    with pytest.raises(HTTPException):
        await runtime.database.bot_tasks.read(None, bot.id, other.id, scope=child_run.scope)
    for body in (
        BotTaskEdit(version=2, request_key="rename", title="Not permitted"),
        BotTaskEdit(version=2, request_key="relink", depends_on=[UUID(other.id)]),
        BotTaskEdit(version=2, request_key="assign", assignee={"user_id": actor.id}),
        BotTaskEdit(version=2, request_key="unassign", assignee=None),
    ):
        with pytest.raises(HTTPException):
            await runtime.database.bot_tasks.mutate(None, bot.id, "update", body, task_id=task.id, scope=child_run.scope)
    updated = await runtime.database.bot_tasks.mutate(None, bot.id, "update", BotTaskEdit(
        version=2, request_key="result", status="in_review", description="Checked evidence.",
    ), task_id=task.id, scope=child_run.scope)
    assert updated.status == "in_review"
    # Direct human follow-up in a child is still a child task, not board management.
    with pytest.raises(HTTPException):
        await runtime.database.bot_tasks.mutate(None, bot.id, "create", BotTaskCreate(
            request_key="child-create", title="Forbidden",
        ), scope=replace(child_run.scope, delegation_generated=False))


async def test_queued_input_does_not_supersede_active_work_but_stop_fences_writes(runtime, actor):
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    body = BotTaskCreate(request_key="obsolete", title="Old instruction")
    queued = await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(
        prompt="Changed instructions.", request_key="steering", mode="asap",
    ))
    assert queued.status == "queued"  # Bot inputs always keep their original task authority.
    created = await runtime.database.bot_tasks.mutate(
        None, bot.id, "create", body, scope=prepared.scope, input_id=prepared.scope.turn_id,
    )
    await runtime.database.stop(actor, prepared.scope.session_id)
    with pytest.raises(PermissionError):
        await runtime.database.bot_tasks.mutate(
            None, bot.id, "update", BotTaskEdit(version=1, request_key="late", status="complete"),
            task_id=created.id, scope=prepared.scope,
        )


@pytest.mark.parametrize("source", ["personal", "legacy", "other_bot"])
async def test_model_cannot_invent_task_board_scope(runtime, actor, source):
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    scope = prepared.scope
    if source == "personal":
        scope = replace(scope, bot=None)
    elif source == "legacy":
        scope = replace(scope, bot=replace(scope.bot, conversation_scope="audience"))
    else:
        other = (await create(runtime, actor, "other")).bot
        bot = other
    with pytest.raises(HTTPException):
        await runtime.database.bot_tasks.mutate(None, bot.id, "create", BotTaskCreate(
            request_key="wrong-scope", title="Must not appear",
        ), scope=scope)


async def test_listing_filters_and_deletion_do_not_stop_or_delete_session(runtime, actor):
    bot = (await create(runtime, actor)).bot
    a = await ticket(runtime, actor, bot.id, "a", folder="Release", title="100% verified")
    b = await ticket(runtime, actor, bot.id, "b", folder="Release", status="in_review")
    await ticket(runtime, actor, bot.id, "c", folder="Other")
    page = await runtime.database.bot_tasks.listing(actor, bot.id, folder="Release", limit=1)
    assert [row.id for row in page.items] == [a.id] and page.next_after == 1
    assert [row.id for row in (await runtime.database.bot_tasks.listing(
        actor, bot.id, folder="Release", after=page.next_after,
    )).items] == [b.id]
    assert [row.id for row in (await runtime.database.bot_tasks.listing(actor, bot.id, search="%")).items] == [a.id]
    session = await runtime.database.bot_execution.open(actor, bot.id)
    claimed = await runtime.database.bot_tasks.mutate(actor, bot.id, "claim", BotTaskClaim(
        version=1, request_key="claim", session_id=session.id,
    ), task_id=a.id)
    body = BotTaskMutation(version=claimed.version, request_key="delete")
    removed = await runtime.database.bot_tasks.mutate(actor, bot.id, "delete", body, task_id=a.id)
    assert removed.deleted and removed.claimed
    assert await runtime.database.bot_tasks.mutate(actor, bot.id, "delete", body, task_id=a.id) == removed
    assert not (await runtime.database.session(actor, session.id)).deleted
    assert a.id not in {row.id for row in (await runtime.database.bot_tasks.listing(actor, bot.id)).items}


async def test_standalone_never_equates_users_with_organization_members(runtime, actor):
    bot = (await create(runtime, actor)).bot
    with pytest.raises(HTTPException):
        await runtime.database.bot_tasks.policy(actor, bot.id, BotTaskBoardEdit(
            revision=1, visibility="organization", acknowledge_shared_content=True,
        ))
    assert (await runtime.database.bot_tasks.listing(actor, bot.id)).board.visibility == "private"


async def test_bot_deletion_erases_board_content_and_audit_payloads(runtime, actor):
    bot = (await create(runtime, actor)).bot
    task = await ticket(runtime, actor, bot.id, title="Private title", description="Private notes", tags=["private"])
    service = BotDeletionService(runtime)
    await service.request(actor, bot.id, BotDelete(
        revision=bot.revision, request_key="erase-board", confirm_name=bot.name,
    ))
    assert await service.finish(bot.id)
    async with runtime.database.sessions() as db:
        row = await db.get(BotTask, task.id)
        assert row.deleted and row.title == "Deleted task"
        assert runtime.security.unseal(row.description) == b""
        assert json.loads(runtime.security.unseal(row.tags)) == []
        change = (await db.scalars(select(BotTaskChange).where(BotTaskChange.task_id == task.id))).one()
        assert json.loads(runtime.security.unseal(change.detail)) == {}
    with pytest.raises(HTTPException):
        await runtime.database.bot_tasks.read(actor, bot.id, task.id)


async def test_typed_http_contract_rejects_invalid_queries_and_payloads(runtime, actor):
    bot = (await create(runtime, actor)).bot
    async with sign_in(runtime) as client:
        response = await client.post(f"/api/bots/{bot.id}/tasks", json={
            "title": "HTTP ticket", "request_key": "http",
        })
        assert response.status_code == 200, response.text
        task_id = response.json()["id"]
        assert response.json() == (await runtime.database.bot_tasks.read(actor, bot.id, task_id)).model_dump(mode="json")
        page = await client.get(f"/api/bots/{bot.id}/tasks")
        assert page.headers["Cache-Control"] == "no-store"
        assert page.json() == (await runtime.database.bot_tasks.listing(actor, bot.id)).model_dump(mode="json")
        for query in ("limit=101", "after=-1", "status=unknown"):
            assert (await client.get(f"/api/bots/{bot.id}/tasks?{query}")).status_code == 422
        response = await client.patch(f"/api/bots/{bot.id}/tasks/{task_id}", json={
            "version": 1, "request_key": "edit", "tags": ["duplicate", "duplicate"],
        })
        assert response.status_code == 422
