"""SQLite lifetime checks with canonical identity seams isolated; not PG/E2E proof."""

from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from app.credentials import Capability
from sqlalchemy import select
from test_bot_execution import active_bot
from test_bots import create
from test_delegated_sessions import finish

from moyai import bot_secret_changes, bot_secret_requests
from moyai.bot_configuration_proposals import source_fence
from moyai.bot_execution_models import BotInputReceipt
from moyai.bot_models import Bot
from moyai.bot_resource_models import BotSecretRequestIndex
from moyai.bot_secret_changes import (
    BotSecretChangeInput,
    BotSecretChanges,
    SecretChangeRecord,
    SecretChangeResult,
)
from moyai.bot_secret_intents import available
from moyai.bot_secret_requests import (
    BotSecretRequestInput,
    BotSecretRequests,
    SecretRequestRecord,
    SecretSelection,
)
from moyai.models import Event, Turn
from moyai.product_identity import ProductGrant


async def intent(runtime, actor, domain, state):
    bot = (await create(runtime, actor, "Secret fence")).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    prepared.scope.product_grant = ProductGrant(actor.id, "test-authority")
    execution = SimpleNamespace(
        database=runtime.database, writer=AsyncMock(),
        identity=SimpleNamespace(admission_gate=AsyncMock(), individual_for_admission=AsyncMock()),
        authorize=AsyncMock(),
    )
    owner = SimpleNamespace(database=runtime.database, execution=execution)
    common = {
        "requester_grant": prepared.scope.product_grant, "bot_id": bot.id, "bot_name": bot.name,
        "bot_revision": bot.revision, "root_turn_id": prepared.scope.turn_id, "parent_authority_digest": "test-digest",
        "expires_at": (datetime.now(UTC) + timedelta(days=1)).isoformat(), "state": state,
    }
    if domain == "personal":
        service = BotSecretRequests(owner)
        value = SecretRequestRecord(
            **common, slack_required=False,
            request=BotSecretRequestInput(capability=Capability(provider="generic", name="test"), reason="Test access."),
            selection=SecretSelection(
                secret_id="test-secret", secret_revision=1, source_fingerprint="test-fingerprint",
                previous_revision=0, bot_revision=bot.revision, slack_allowed=False, policy="private-creator-v1",
            ) if state == "ready" else None,
        )
        module = bot_secret_requests
    else:
        service = BotSecretChanges(owner)
        value = SecretChangeRecord(
            **common, request=BotSecretChangeInput(action="remove", key="TEST_KEY", reason="Remove unused key."),
            secret_id="test-secret", secret_revision=1,
            result=SecretChangeResult(
                secret_id="test-secret", secret_revision=2, bot_revision=bot.revision, editor_id=actor.id,
            ) if state == "saved" else None,
            continuation="pending" if state == "saved" else None,
        )
        module = bot_secret_changes
    async with runtime.database.sessions.begin() as db:
        event = Event(
            session_id=prepared.scope.session_id, turn_id=prepared.scope.turn_id,
            identity=module.PREFIX + prepared.scope.turn_id,
            kind=f"bot_secret_{'request' if domain == 'personal' else 'change'}.{state}",
            content=runtime.security.seal(value.model_dump_json()),
        )
        db.add(event)
        await db.flush()
        db.add(BotSecretRequestIndex(event_id=event.id, bot_id=bot.id, requester_id=actor.id, active=True))
    return SimpleNamespace(service=service, execution=execution, module=module, prepared=prepared, event=event.id, value=value)


@pytest.mark.parametrize("domain,state", [("personal", "ready"), ("owned", "ready"), ("owned", "saved")])
async def test_expiry_after_source_wait_closes_intent_without_mutation(runtime, actor, monkeypatch, domain, state):
    f = await intent(runtime, actor, domain, state)
    # Native source checks use the local identity; canonical identity is isolated above.
    f.prepared.scope.product_grant = None
    await finish(runtime, f.prepared, "Ready.")
    expiry = datetime.fromisoformat(f.value.expires_at)
    clock = [expiry - timedelta(seconds=1)]

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock[0]

    async def waited(_execution, db, event, _value, **kwargs):
        assert kwargs["admitting"]
        turn, bot = await db.get(Turn, event.turn_id), await db.get(Bot, f.value.bot_id)
        await source_fence(runtime.database, db, turn)
        clock[0] = expiry
        return turn, bot, f.prepared.scope.bot

    mutation = AsyncMock(side_effect=AssertionError("Expired intent reached mutation/admission."))
    monkeypatch.setattr(f.module, "datetime", Clock)
    monkeypatch.setattr(f.module, "source", waited)
    monkeypatch.setattr(f.service, "_selection" if domain == "personal" else "_mutate", mutation)
    monkeypatch.setattr(runtime.database.bot_execution, "continue_after_configuration", mutation)
    assert await f.service.apply(f.event) is None
    mutation.assert_not_awaited()
    async with runtime.database.sessions() as db:
        value = f.service._load(await db.get(Event, f.event))
        assert not (await db.get(BotSecretRequestIndex, f.event)).active
        assert not list(await db.scalars(select(BotInputReceipt).where(
            BotInputReceipt.source.in_(("secret_grant", "secret_change")),
        )))
    if state == "saved":
        assert value.state == "saved" and value.result == f.value.result
        assert value.continuation == "suppressed" and value.transition is None
    else:
        assert value.state == "stale" and value.result is None


@pytest.mark.parametrize("domain", ["personal", "owned"])
async def test_metadata_review_uses_shared_gate_without_writer_upgrade(runtime, actor, monkeypatch, domain):
    f = await intent(runtime, actor, domain, "pending")

    async def source(_execution, db, event, _value, **_kwargs):
        return await db.get(Turn, event.turn_id), await db.get(Bot, f.value.bot_id), f.prepared.scope.bot

    monkeypatch.setattr(f.module, "source", source)
    if domain == "personal":
        monkeypatch.setattr(f.service, "_choices", AsyncMock(return_value=([], False)))
    else:
        monkeypatch.setattr(f.service, "_unchanged", AsyncMock())
    assert (await f.service.review(actor, f.event)).can_decide
    f.execution.identity.admission_gate.assert_awaited_once()
    f.execution.writer.assert_not_awaited()


async def test_output_availability_uses_shared_gate(runtime, actor, monkeypatch):
    f = await intent(runtime, actor, "personal", "pending")
    monkeypatch.setattr(runtime.database, "human_origin", AsyncMock(return_value=f.prepared.scope.turn_id))
    assert await available(f.execution, f.prepared.scope, f.prepared.scope.root_run_id)
    f.execution.identity.admission_gate.assert_awaited_once()
    f.execution.authorize.assert_awaited_once()
    f.execution.identity.individual_for_admission.assert_awaited_once()
    f.execution.writer.assert_not_awaited()
