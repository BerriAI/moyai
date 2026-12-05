"""Recovery invariants; actual model/Modal proof is recorded separately."""
from __future__ import annotations

import asyncio
import json
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

import asyncpg
import pytest
import pytest_asyncio
from pydantic import TypeAdapter
from pydantic_ai import Conversation, ConversationTypeAdapter
from pydantic_ai.workspaces import WorkspaceRef
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from temporalio.exceptions import ApplicationError

from moyai.activities import save_computer
from moyai.answer_settlement import ModalSnapshots
from moyai.contracts import NewMessage, NewSession
from moyai.database import Database
from moyai.effects import EffectReceipts
from moyai.models import Effect, Session, Turn, User
from moyai.security import Security
from moyai.settings import Settings
from moyai.workspace_recovery import checkpoint

REFERENCE = {"provider": "modal", "id": "sb-original"}
RESTORED = {"provider": "modal", "id": "sb-restored"}


async def interrupted(runtime, active, monkeypatch):
    from pydantic_ai.messages import ModelRequest, ModelResponse, TextPart, UserPromptPart
    from pydantic_ai_harness.step_persistence import ContinuableSnapshot

    session, turn, prepared = active
    async with runtime.database.sessions.begin() as db:
        current = await db.get(Session, session.id)
        current.workspace = json.dumps(REFERENCE)
        current.workspace_scope = prepared.scope.workspace_key
    await runtime.stores.steps.save_snapshot(ContinuableSnapshot(
        run_id=turn.id, step_index=2, state="interrupted", messages=[
            ModelRequest(parts=[UserPromptPart("Edit the files")]),
            ModelResponse(parts=[TextPart("The edits are saved; checking them next.")]),
        ],
    ))
    capture = AsyncMock(return_value="im-interrupted-files")
    monkeypatch.setattr(runtime.database.answers, "snapshots", SimpleNamespace(capture=capture))
    return capture


async def saved(runtime, active, monkeypatch, *, waiting=True):
    monkeypatch.setattr("moyai.activities.current", lambda: runtime)
    session, turn, prepared = active
    conversation = ConversationTypeAdapter.dump_json(Conversation(
        conversation_id=prepared.scope.conversation_id,
    )).decode()
    assert await runtime.database.save_result(
        prepared.scope, conversation=conversation, output="" if waiting else "Saved.",
        workspace=REFERENCE, usage={"requests": 1}, deferred=waiting, checkpoint_workspace=True,
    )
    capture = AsyncMock(return_value="im-checkpoint")
    monkeypatch.setattr(runtime.database.answers, "snapshots", SimpleNamespace(capture=capture))
    return session, turn, prepared, capture


async def resumed(runtime, actor, active, monkeypatch, *, waiting=True):
    session, turn, _prepared, capture = await saved(runtime, active, monkeypatch, waiting=waiting)
    await save_computer(turn.id, REFERENCE)
    if waiting:
        followup = await runtime.database.resume(
            actor, session.id, turn.id, "approved-once", {"approvals": {"original-call": True}},
        )
    else:
        followup = await runtime.admission.submit(
            actor, session.id, NewMessage(prompt="Continue with the same files.", request_key="cold-followup"),
        )
    assert (await runtime.database.claim_next()).id == followup.id
    return session, turn, await runtime.admission.prepare(followup.id), capture


@pytest.mark.parametrize("mode", ["bound", "historical", "terminated"])
async def test_modal_snapshot_adapter_preserves_capture_modes_and_timeouts(monkeypatch, mode):
    capture = AsyncMock(return_value=SimpleNamespace(object_id="im-captured"))
    poll = AsyncMock(return_value=0 if mode == "terminated" else None)
    sandbox = SimpleNamespace(poll=SimpleNamespace(aio=poll), snapshot_filesystem=SimpleNamespace(aio=capture))
    from_id, historical = AsyncMock(return_value=sandbox), AsyncMock(return_value=sandbox)
    monkeypatch.setattr("moyai.answer_settlement.modal.Sandbox.from_id.aio", from_id)
    monkeypatch.setattr("moyai.answer_settlement.ModalSandbox", lambda: SimpleNamespace(
        backend=lambda _ref: SimpleNamespace(get_sandbox=historical),
    ))
    reference = TypeAdapter(WorkspaceRef).validate_python(REFERENCE)
    if mode == "terminated":
        with pytest.raises(ApplicationError):
            await ModalSnapshots().capture(reference, require_live=True)
        capture.assert_not_awaited()
    else:
        assert await ModalSnapshots().capture(reference, require_live=mode == "bound") == "im-captured"
        capture.assert_awaited_once_with(timeout=120)
    if mode == "historical":
        historical.assert_awaited_once()
        from_id.assert_not_awaited()
        poll.assert_not_awaited()
    else:
        from_id.assert_awaited_once_with(REFERENCE["id"])
        poll.assert_awaited_once()
        historical.assert_not_awaited()


@pytest_asyncio.fixture
async def checkpoint_postgres(tmp_path):
    address = os.getenv("MOYAI_TEST_POSTGRES")
    if not address:
        pytest.skip("Set a disposable local PostgreSQL URL.")
    parsed = urlsplit(address)
    assert parsed.hostname in {"127.0.0.1", "localhost", "::1"}
    name = "moyai_checkpoint_" + uuid4().hex
    admin = await asyncpg.connect(address)
    await admin.execute(f'CREATE DATABASE "{name}" ENCODING \'UTF8\' TEMPLATE template0')
    settings = Settings(
        _env_file=None, data_dir=tmp_path,
        database_url=urlunsplit(parsed._replace(path="/" + name)),
        workspace_password="test-password-12345", default_model="test",
        encryption_key="local-checkpoint-race-test-key-for-isolated-fixtures-only",
    )
    database = Database(settings, Security(settings.master_key))
    try:
        await database.start()
        async with database.sessions() as db:
            actor = await db.scalar(select(User).where(User.username == "admin"))
        session = await database.create_session(actor, NewSession())
        turn = await database.admission.submit(actor, session.id, NewMessage(prompt="Pause safely.", request_key="race"))
        await database.claim_next()
        prepared = await database.admission.prepare(turn.id)
        await database.save_result(
            prepared.scope,
            conversation=ConversationTypeAdapter.dump_json(Conversation()).decode(),
            output="", workspace=REFERENCE, usage={}, deferred=True, checkpoint_workspace=True,
        )
        yield database, actor, session, turn, admin, name
    finally:
        await database.close()
        await admin.execute(f'DROP DATABASE "{name}" WITH (FORCE)')
        await admin.close()


@pytest.mark.parametrize("settlement", ["settle", "stopped"])
async def test_checkpoint_fallback_serializes_with_stop(checkpoint_postgres, monkeypatch, settlement):
    database, actor, session, turn, admin, name = checkpoint_postgres
    observed, release = asyncio.Event(), asyncio.Event()
    original_get = AsyncSession.get
    settling = None

    async def pause_after_read(db, model, identity, *args, **kwargs):
        result = await original_get(db, model, identity, *args, **kwargs)
        if asyncio.current_task() is settling and model is Session:
            observed.set()
            await release.wait()
        return result

    monkeypatch.setattr(AsyncSession, "get", pause_after_read)
    settling = asyncio.create_task(getattr(database, settlement)(turn.id))
    stopping = None
    try:
        await asyncio.wait_for(observed.wait(), 5)
        stopping = asyncio.create_task(database.stop(actor, session.id))

        async def stop_is_waiting_on_row():
            while not await admin.fetchval(
                "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND wait_event_type='Lock')", name,
            ):
                if stopping.done():
                    raise AssertionError("Stop bypassed the settlement row lock.")
                await asyncio.sleep(0.01)

        await asyncio.wait_for(stop_is_waiting_on_row(), 5)
    finally:
        release.set()
        await settling
        if stopping is not None:
            await stopping
    async with database.sessions() as db:
        current, saved_turn = await db.get(Session, session.id), await db.get(Turn, turn.id)
        assert current.status == saved_turn.status == "stopped"
        assert saved_turn.result_accepted and saved_turn.conversation
    await database.stopped(turn.id)
    async with database.sessions() as db:
        assert (await db.get(Session, session.id)).active_turn is None


async def test_postgres_final_answer_settles_failed_action_before_backup(checkpoint_postgres, monkeypatch):
    database, actor, *_ = checkpoint_postgres
    session = await database.create_session(actor, NewSession())
    turn = await database.admission.submit(actor, session.id, NewMessage(prompt="Save the result.", request_key="final"))
    assert (await database.claim_next()).id == turn.id
    prepared = await database.admission.prepare(turn.id)
    await EffectReceipts(database).reserve(prepared.scope, "publication", "github_publish_branch", {})
    await database.save_result(
        prepared.scope, conversation=ConversationTypeAdapter.dump_json(Conversation()).decode(),
        output="The files are ready, but publication failed.", workspace=REFERENCE, usage={},
        checkpoint_workspace=True,
    )
    capture = AsyncMock(return_value="im-saved")
    monkeypatch.setattr(database.answers, "snapshots", SimpleNamespace(capture=capture))
    await database.answers.save_computer(turn.id, REFERENCE, product=False)
    capture.assert_awaited_once()
    async with database.sessions() as db:
        current = await db.get(Session, session.id)
        assert current.status == "idle" and current.save_warning is None
        assert checkpoint(current.snapshot).image_id == "im-saved"
        assert (await db.get(Effect, "publication")).state == "failed"
