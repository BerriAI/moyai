"""Bot schedules cross the canonical PostgreSQL and native admission interfaces."""

import asyncio
import json
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
import test_product_automations as automation
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import select, text

from moyai.automations.product_automation_models import ProductAutomationOperation as Operation
from moyai.automations.product_automations import AutomationDefinition, Migration, Mutation, Save
from moyai.bot_contracts import BotControl, BotCreate, BotEdit, BotMemberEdit, BotMemberRemove, BotPermissions
from moyai.bot_execution_models import BotInputReceipt, BotTurnAuthority
from moyai.models import Message, Turn

pytestmark = automation.pytestmark
automations = automation.automations
admitted_product = automation.admitted_product


async def bot_schedule(ctx, *, activate=True):
    bot = await ctx.product.database.bots.create(
        ctx.product.actor, BotCreate(request_key=uuid4().hex, name="Scheduled helper"),
    )
    created = await automation.create(ctx, bot_id=bot.bot.id, visibility="private", model="")
    if not activate:
        return bot.bot, created, None
    migrated = await ctx.service.mutate(
        ctx.grant, "migrate", created["id"],
        Migration(revision=created["revision"], request_key=uuid4().hex, activate=True),
    )
    await ctx.service.reconcile(created["id"])
    async with ctx.product.database.sessions() as db:
        binding = await db.get(automation.Binding, created["id"])
    return bot.bot, migrated, binding


async def test_bot_deletion_retires_schedules_and_prevents_occurrence_admission(automations):
    from types import SimpleNamespace

    from moyai.bot_contracts import BotDelete
    from moyai.bot_deletion import BotDeletionService

    ctx = automations
    bot, saved, binding = await bot_schedule(ctx)
    runtime = SimpleNamespace(database=ctx.product.database, product_automations=ctx.service, product_secrets=None)
    current = await ctx.product.database.bots.read(ctx.product.actor, bot.id)
    await BotDeletionService(runtime).request(ctx.product.actor, bot.id, BotDelete(
        revision=current.revision, request_key="delete-with-schedule", confirm_name=current.name,
    ))
    outcome = await automation.occurrence(ctx, saved, binding)
    assert outcome["status"] != "admitted"
    assert (await ctx.service.reconcile(saved["id"]))["status"] == "ready"
    async with ctx.product.database.sessions() as db:
        retired = await db.get(automation.Binding, saved["id"])
        assert retired.state == "deleted" and json.loads(retired.schedule_ids) == []


async def member(ctx, bot, *, use=False, configure=False):
    user_id = "google:" + uuid4().hex
    email = user_id.removeprefix("google:") + "@example.test"
    async with ctx.product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.users VALUES (:id,'google',:email,'Member',NULL,'c','u')"
        ), {"id": user_id, "email": email})
    principal = await ctx.product.adapter.current(user_id)
    async with ctx.product.database.sessions.begin() as db:
        actor = await ctx.product.adapter.project_native_user(db, principal)
    await ctx.product.database.bots.set_member(ctx.product.actor, bot.id, BotMemberEdit(
        revision=bot.revision, username=email,
        permissions=BotPermissions(can_use=use, can_configure=configure),
        acknowledge_history=True,
    ))
    return principal, actor


async def test_schedule_uses_bot_coordinator_and_generated_authority(automations):
    ctx = automations
    bot, saved, binding = await bot_schedule(ctx)
    stamp = datetime.now(UTC)
    first, retry = await asyncio.gather(*(
        automation.occurrence(ctx, saved, binding, stamp=stamp) for _ in range(2)
    ))
    assert first == retry and first["status"] == "admitted"
    current = await ctx.product.database.bot_execution.open(ctx.product.actor, bot.id)
    assert first["session_id"] == current.id
    async with ctx.product.database.sessions() as db:
        turn = await db.get(Turn, first["turn_id"])
        assert turn.actor_id == ctx.product.actor.id
        receipt = await db.scalar(select(BotInputReceipt).where(BotInputReceipt.turn_id == turn.id))
        assert receipt.source == "automation"
        message = await db.scalar(select(Message).where(Message.turn_id == turn.id))
        assert message.role == "system" and message.author_id is None
        authority, grants = await ctx.product.database.bot_execution.authorize(db, turn)
        assert authority.bot_id == bot.id and authority.payer_id == ctx.product.actor.id and grants == []
    assert (await ctx.product.database.claim_next()).id == first["turn_id"]
    prepared = await ctx.product.database.admission.prepare(first["turn_id"])
    assert prepared.scope.authority.visibility == "bot"
    assert prepared.scope.authority.surface == "bot"
    async with ctx.product.database.sessions() as db:
        assert await ctx.product.database.human_origin(db, prepared.scope) is None


@pytest.mark.parametrize(("start_minutes", "end_minutes", "scheduled_minutes", "expected"), [
    (-5, 5, 0, "admitted"),
    (-5, 5, -6, "skipped"),
    (-5, 5, 6, "skipped"),
    (5, 10, 6, "skipped"),  # A forged future timestamp cannot bypass the start.
    (-10, -5, -6, "skipped"),  # A late delivery cannot start after the window.
])
async def test_bot_schedule_checks_window_at_delivery_and_preserves_retry_receipts(
    automations, start_minutes, end_minutes, scheduled_minutes, expected,
):
    from moyai.automations.product_automations import native_schedule_id

    ctx = automations
    at = datetime.now(UTC)
    bot = await ctx.product.database.bots.create(ctx.product.actor, BotCreate(
        request_key=uuid4().hex, name="Finite release watcher",
    ))
    saved, binding = await automation.activate(
        ctx, bot_id=bot.bot.id, visibility="private", model="",
        triggers=[{"id": "default", "schedule": {
            "frequency": "hourly",
            "start_at": at + timedelta(minutes=start_minutes),
            "end_at": at + timedelta(minutes=end_minutes),
        }}],
    )
    spec = ctx.remote.schedules[native_schedule_id(saved["id"], "default")].spec
    assert spec.start_at == at + timedelta(minutes=start_minutes)
    assert spec.end_at == at + timedelta(minutes=end_minutes)
    stamp = at + timedelta(minutes=scheduled_minutes)
    result = await automation.occurrence(ctx, saved, binding, stamp=stamp)
    assert result["status"] == expected
    assert await automation.occurrence(ctx, saved, binding, stamp=stamp) == result
    if expected == "skipped":
        assert result["turn_id"] is None
        history = await ctx.service.history(ctx.grant, saved["id"])
        assert len(history["history"]) == 1
        assert "outside its schedule window" in history["history"][0]["detail"]


async def test_schedule_follows_restarted_current_coordinator(automations):
    ctx = automations
    bot, saved, binding = await bot_schedule(ctx)
    first = await automation.occurrence(ctx, saved, binding)
    await ctx.product.database.bots.control(ctx.product.actor, bot.id, BotControl(revision=1, action="restart"))
    second = await automation.occurrence(ctx, saved, binding)
    assert first["session_id"] != second["session_id"]
    assert second["session_id"] == (await ctx.product.database.bot_execution.open(ctx.product.actor, bot.id)).id
    history = await ctx.service.history(ctx.grant, saved["id"])
    assert len(history["history"]) == 2


async def test_paused_archived_and_missed_bot_occurrences_do_not_backfill(automations):
    ctx = automations
    bot, saved, binding = await bot_schedule(ctx)
    before_pause = datetime.now(UTC)
    for action, revision in [("pause", 1), ("archive", 2), ("unarchive", 3)]:
        await ctx.product.database.bots.control(ctx.product.actor, bot.id, BotControl(revision=revision, action=action))
        assert (await automation.occurrence(ctx, saved, binding))["status"] == "skipped"
    await ctx.product.database.bots.control(ctx.product.actor, bot.id, BotControl(revision=4, action="resume"))
    assert (await automation.occurrence(ctx, saved, binding, stamp=before_pause))["status"] == "skipped"
    assert (await automation.occurrence(ctx, saved, binding))["status"] == "admitted"


async def test_configurer_mutates_bot_schedule_without_borrowing_personal_authority(automations):
    ctx = automations
    bot, created, _ = await bot_schedule(ctx, activate=False)
    principal, _ = await member(ctx, bot, configure=True)
    migrated = await ctx.service.mutate(principal.grant, "migrate", created["id"], Migration(
        revision=created["revision"], request_key="member-enable", activate=True,
    ))
    await ctx.service.reconcile(created["id"])
    async with ctx.product.database.sessions() as db:
        binding = await db.get(automation.Binding, created["id"])
        assert binding.owner_id == ctx.grant.user_id
        assert binding.authority_version == ctx.grant.authority_version
        assert await db.get(Operation, (principal.id, "http", "member-enable")) is not None
    assert len((await ctx.service.listing(principal.grant, bot_id=bot.id))["automations"]) == 1
    assert (await ctx.service.preview(principal.grant, created["id"]))["capabilities"]["update"]
    result = await automation.occurrence(ctx, migrated, binding)
    assert result["status"] == "admitted"
    with pytest.raises(HTTPException) as denied:
        await ctx.service.run_now(principal.grant, created["id"], Mutation(
            revision=migrated["revision"], request_key="configure-only-run",
        ))
    assert denied.value.status_code == 403
    with pytest.raises(HTTPException):
        await ctx.service.history(principal.grant, created["id"], shared_library=True)


async def test_use_members_read_runs_but_cannot_configure_and_library_never_exports_bot_schedules(automations):
    ctx = automations
    bot, saved, binding = await bot_schedule(ctx)
    principal, _ = await member(ctx, bot, use=True)
    occurrence = await automation.occurrence(ctx, saved, binding)
    history = await ctx.service.history(principal.grant, saved["id"], shared_library=True)
    assert history["history"][0]["session_id"] == occurrence["session_id"]
    for grant in (ctx.grant, principal.grant):
        assert (await ctx.service.listing(grant, shared_library=True))["automations"] == []
    for call in (
        ctx.service.listing(principal.grant, bot_id=bot.id),
        ctx.service.preview(principal.grant, saved["id"], shared_library=True),
        ctx.service.mutate(principal.grant, "pause", saved["id"], Mutation(
            revision=saved["revision"], request_key="use-only-pause",
        )),
    ):
        with pytest.raises(HTTPException) as denied:
            await call
        assert denied.value.status_code == 403


async def test_saved_bot_owner_is_immutable_and_rejects_personal_execution_fields(automations):
    ctx = automations
    bot, saved, _ = await bot_schedule(ctx, activate=False)
    for extra in ({"model": "test"}, {"session_id": str(uuid4())}, {"visibility": "shared"},
                  {"connection_ids": [str(uuid4())]}, {"environment_id": "auto"}):
        with pytest.raises(ValidationError):
            automation.definition(bot_id=bot.id, **{"visibility": "private", "model": "", **extra})
    preview = await ctx.service.preview(ctx.grant, saved["id"])
    definition = AutomationDefinition.model_validate({**preview["definition"], "bot_id": None})
    with pytest.raises(HTTPException) as denied:
        await ctx.service.mutate(ctx.grant, "update", saved["id"], Save(
            revision=saved["revision"], request_key="detach-bot-owner", definition=definition,
        ))
    assert denied.value.status_code == 409
    async with ctx.product.database.sessions() as db:
        assert json.loads((await ctx.service._row(db, saved["id"]))["definition"])["bot_id"] == bot.id


async def test_bot_schedule_pause_remove_and_duplicate_run_reuse_existing_receipts(automations):
    ctx = automations
    _, saved, binding = await bot_schedule(ctx)
    body = Mutation(revision=saved["revision"], request_key="manual-bot-work")
    first = await ctx.service.run_now(ctx.grant, saved["id"], body)
    assert await ctx.service.run_now(ctx.grant, saved["id"], body) == first
    paused = await ctx.service.mutate(ctx.grant, "pause", saved["id"], Mutation(
        revision=saved["revision"], request_key="pause-schedule",
    ))
    assert (await automation.occurrence(ctx, saved, binding))["status"] == "skipped"
    retired = await ctx.service.mutate(ctx.grant, "retire", saved["id"], Mutation(
        revision=paused["revision"], request_key="remove-schedule",
    ))
    await ctx.service.reconcile(saved["id"])
    assert retired["native_state"] == "deleted"
    assert not ctx.remote.schedules
    assert (await ctx.service.history(ctx.grant, saved["id"]))["history"]


async def test_configurer_creation_and_revocation_recheck_authority_before_idempotent_reply(automations):
    ctx = automations
    bot, _, _ = await bot_schedule(ctx, activate=False)
    principal, actor = await member(ctx, bot, configure=True)
    body = Save(revision=0, request_key="member-owned-bot-schedule", definition=automation.definition(
        name="Member requested work", bot_id=bot.id, visibility="private", model="",
    ))
    created = await ctx.service.mutate(principal.grant, "create", None, body)
    assert await ctx.service.mutate(principal.grant, "create", None, body) == created
    async with ctx.product.database.sessions() as db:
        row = await ctx.service._row(db, created["id"])
        assert row["owner_id"] == bot.owner_id
        assert (await db.get(automation.Binding, created["id"])).state == "paused"
    await ctx.product.database.bots.remove_member(
        ctx.product.actor, bot.id, BotMemberRemove(revision=2, user_id=actor.id),
    )
    for call in (
        ctx.service.mutate(principal.grant, "create", None, body),
        ctx.service.listing(principal.grant, bot_id=bot.id),
        ctx.service.preview(principal.grant, created["id"], shared_library=True),
    ):
        with pytest.raises(HTTPException) as denied:
            await call
        assert denied.value.status_code == 404


async def test_occurrences_capture_current_bot_instructions_without_reapproving_the_schedule(automations):
    ctx = automations
    bot, saved, binding = await bot_schedule(ctx)
    first = await automation.occurrence(ctx, saved, binding)
    await ctx.product.database.bots.edit(ctx.product.actor, bot.id, BotEdit(
        revision=1, name=bot.name, description=bot.description, avatar=bot.avatar,
        instructions="Use these newly reviewed bot instructions.",
    ))
    second = await automation.occurrence(ctx, saved, binding)
    assert second["status"] == "admitted" and first["session_id"] == second["session_id"]
    async with ctx.product.database.sessions() as db:
        first_authority = await db.get(BotTurnAuthority, first["turn_id"])
        second_authority = await db.get(BotTurnAuthority, second["turn_id"])
        unseal = ctx.product.database.security.unseal
        assert unseal(first_authority.instructions) != unseal(second_authority.instructions)
        assert json.loads(unseal(second_authority.instructions))["instructions"] == "Use these newly reviewed bot instructions."
        assert (await ctx.service._row(db, saved["id"]))["revision"] == saved["revision"]
