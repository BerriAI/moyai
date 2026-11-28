"""Saved status must preserve account provenance and retirement intent."""

from unittest.mock import create_autospec

import pytest
from sqlalchemy import update
from test_personal_dot import observer
from test_product_automations import definition

from moyai.automations.product_automation_models import ProductAutomationBinding
from moyai.automations.product_automations import AttentionRecord, ProductAutomationService
from moyai.dot_status import read
from moyai.models import Connection, Turn, User
from moyai.runtime import Runtime


@pytest.mark.parametrize("discovery", [False, True])
@pytest.mark.parametrize("replace_account", [False, True])
async def test_snapshotless_checks_do_not_infer_account_identity(
    runtime: Runtime, actor: User, discovery: bool, replace_account: bool,
) -> None:
    _, connection, _, prepared = await observer(runtime, actor, discovery=discovery)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(Turn).where(Turn.id == prepared.scope.turn_id).values(
            status="failed", error="Synthetic failure before a research snapshot.",
        ))
        if replace_account:
            await db.execute(update(Connection).where(Connection.id == connection.id).values(
                name="Replacement account",
                credential=runtime.security.seal("replacement-synthetic-credential"),
                revision=Connection.revision + 1,
            ))

    check = (await read(runtime.database, actor, None)).checks[0]
    assert check.turn_id == prepared.scope.turn_id
    assert check.status == "failed" and check.coverage == "unknown"
    assert not check.notified
    assert check.accounts == []
    assert check.unavailable_account_count == 1
    assert connection.name not in check.model_dump_json()
    assert "Replacement account" not in check.model_dump_json()


async def test_retirement_is_visible_before_schedule_sync_finishes(
    runtime: Runtime, actor: User,
) -> None:
    destination, connection, binding, _ = await observer(runtime, actor, discovery=True)
    saved_definition = definition(
        kind="attention", attention_mode="discovery", visibility="private",
        session_id=destination, connection_ids=[connection.id],
    )
    record = AttentionRecord.model_validate({
        "id": binding.id, "owner_id": actor.id, "revision": 1,
        "definition": saved_definition.model_dump_json(),
    })
    automations = create_autospec(ProductAutomationService, instance=True)
    automations.attention_records.return_value = (record,)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(ProductAutomationBinding).where(
            ProductAutomationBinding.id == binding.id,
        ).values(sync_state="ready"))
    assert (await read(runtime.database, actor, automations)).schedules[0].state == "active"

    async with runtime.database.sessions.begin() as db:
        await db.execute(update(ProductAutomationBinding).where(
            ProductAutomationBinding.id == binding.id,
        ).values(state="deleted", sync_state="pending"))
    status = await read(runtime.database, actor, automations)
    schedule = status.schedules[0]
    assert status.scheduling_available
    assert schedule.automation_id == binding.id and schedule.state == "retired"
    assert schedule.name == saved_definition.name
    assert schedule.timings == [saved_definition.triggers[0].schedule]
    assert schedule.account_count == 1
