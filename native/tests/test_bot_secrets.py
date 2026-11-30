"""Canonical vault ownership and live broker authorization, with disposable SQL."""

import json
import os
from types import SimpleNamespace

import pytest
from app.credentials import CredentialRequest, ListCredentials
from fastapi import HTTPException
from pydantic import SecretStr, ValidationError
from sqlalchemy import select
from test_bot_inference import shared_bot
from test_product_credential_execution import admitted_product, credentials, product_database

from moyai.bot_contracts import BotControl, BotCreate, BotMemberEdit, BotPermissions
from moyai.bot_models import BotChange
from moyai.bot_secrets import BotSecretCreate, BotSecretRemove, BotSecretReplace, BotSecrets
from moyai.delegation import DelegationService
from moyai.product_credential_models import ProductCredentialRequest

__all__ = ["admitted_product", "credentials", "product_database"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


async def configured(f):
    member, bot = await shared_bot(f)
    library = BotSecrets(f.vault)
    current = await library.listing(f.product.actor, bot.id)
    body = BotSecretCreate(
        bot_revision=current.revision, request_key="bot-key-create", key="RELEASE_API_KEY",
        value=SecretStr("synthetic-bot-secret-value"),
    )
    secret = await library.create(f.product.actor, bot.id, body)
    return SimpleNamespace(member=member, bot=bot, library=library, secret=secret, body=body)


async def handle(f, secret, key="bot-key-use"):
    return await f.service.request(f.scope, f.scope.root_run_id, key, CredentialRequest(
        provider="generic", name="release_api_key", reason="Use the bot's release service.",
        secret_id=secret.id, request_key=key,
    ))


async def test_bot_deletion_revokes_owned_values_and_preexisting_handles(credentials):
    from moyai.bot_contracts import BotDelete
    from moyai.bot_deletion import BotDeletionService

    f = credentials
    state = await configured(f)
    request = await handle(f, state.secret)
    f.runtime.product_secrets, f.runtime.product_automations = f.vault, None
    current = await f.product.database.bots.read(f.product.actor, state.bot.id)
    await BotDeletionService(f.runtime).request(f.product.actor, state.bot.id, BotDelete(
        revision=current.revision, request_key="delete-with-secret", confirm_name=current.name,
    ))
    with pytest.raises((HTTPException, PermissionError)):
        await f.service.materialize(f.scope, [request["request_id"]])
    async with f.product.database.sessions() as db:
        saved = await f.service.secret(db, state.secret.id)
        assert saved["encrypted"] == "" and saved["revoked_at"]


async def test_product_bot_memory_and_work_reads_hold_canonical_authorization_transaction(credentials, monkeypatch):
    import asyncio

    from moyai.bot_contracts import BotDelete
    from moyai.bot_deletion import BotDeletionService
    from moyai.bot_memory import BotMemoryStore
    from moyai.bot_memory_library import BotMemoryLibrary
    from moyai.bot_work import list_work
    from moyai.stores import NativeStores

    f = credentials
    state = await configured(f)
    stores = NativeStores(f.product.database.settings)
    await stores.start(provision=True)
    try:
        library = BotMemoryLibrary(f.product.database, stores)
        files = await library.listing(state.member, state.bot.id)
        assert files.paths == []
        work = await list_work(
            f.product.database, state.member, state.bot.id, view="all", before=None, limit=50,
        )
        assert work.items and work.items[0].session_id == f.scope.session_id
        entered, release = asyncio.Event(), asyncio.Event()
        original = stores.memory.write

        async def slow_write(*args, **kwargs):
            entered.set()
            await release.wait()
            return await original(*args, **kwargs)

        monkeypatch.setattr(stores.memory, "write", slow_write)
        memory = BotMemoryStore(f.product.database, stores.memory, f.scope)
        writing = asyncio.create_task(memory.write(memory.prefix + "note.md", "Saved", expected_version=None))
        await asyncio.wait_for(entered.wait(), 5)
        f.runtime.stores, f.runtime.product_secrets, f.runtime.product_automations = stores, f.vault, None
        bot = await f.product.database.bots.read(f.product.actor, state.bot.id)
        removing = asyncio.create_task(BotDeletionService(f.runtime).request(f.product.actor, bot.id, BotDelete(
            revision=bot.revision, request_key="delete-memory-race", confirm_name=bot.name,
        )))
        await asyncio.sleep(.1)
        assert not removing.done()
        release.set()
        await asyncio.wait_for(asyncio.gather(writing, removing), 10)
        with pytest.raises((HTTPException, PermissionError)):
            await memory.write(memory.prefix + "new.md", "Not saved", expected_version=None)
    finally:
        await stores.close()


@pytest.mark.parametrize("child", [False, True])
async def test_member_and_child_use_only_bot_handles_without_personal_access(credentials, child):
    f = credentials
    state = await configured(f)
    if child:
        result = await DelegationService(f.product.database).start(f.scope, "child", "Use the bot's release key.")
        turn = await f.product.database.claim_next()
        assert turn.session_id == result["session_id"]
        f.scope = (await f.product.database.admission.prepare(turn.id)).scope
    inventory = await f.service.inventory(f.scope, ListCredentials())
    assert [row["id"] for row in inventory["credentials"]] == [state.secret.id]
    assert "synthetic-bot-secret" not in json.dumps(inventory)
    request = await handle(f, state.secret)
    assert request["status"] == "provided"
    values = await f.service.materialize(f.scope, [request["request_id"]])
    assert json.loads(values[0]["value"]) == {"RELEASE_API_KEY": "synthetic-bot-secret-value"}
    async with f.product.database.sessions() as db:
        request_row = await db.get(ProductCredentialRequest, request["request_id"])
        assert request_row.actor_id == state.member.id
        assert "synthetic-bot-secret" not in request_row.capability
        assert not await f.service.visible(db, {
            "lifetime": "persistent", "scope": "personal", "owner_id": state.member.id,
        }, state.member.id, f.scope.session_id)
        assert not await f.service.visible(db, {
            "lifetime": "persistent", "scope": "bot", "owner_id": "bot:another-bot",
        }, state.member.id, f.scope.session_id)


async def test_value_and_audit_are_separate_and_create_retry_cannot_resurrect_deleted_key(credentials):
    f = credentials
    state = await configured(f)
    duplicate = await state.library.create(f.product.actor, state.bot.id, state.body)
    assert duplicate == state.secret
    assert "synthetic-bot-secret" not in duplicate.model_dump_json()
    async with f.product.database.sessions() as db:
        saved = await f.service.secret(db, state.secret.id)
        assert saved["scope"] == "bot" and saved["owner_id"] == "bot:" + state.bot.id
        assert "synthetic-bot-secret" not in saved["encrypted"]
        assert not await f.service.visible(db, saved, f.product.actor.id, f.session.id)
        assert not f.vault.credentials.permitted(saved, {}, f.product.actor.id)
        changes = list(await db.scalars(select(BotChange).where(BotChange.action == "secret_created")))
        assert len(changes) == 1
        assert "synthetic-bot-secret" not in f.product.database.security.unseal(changes[0].detail).decode()
    current = await state.library.listing(f.product.actor, state.bot.id)
    await state.library.change(f.product.actor, state.bot.id, state.secret.id, BotSecretRemove(
        bot_revision=current.revision, revision=state.secret.revision,
    ))
    with pytest.raises(HTTPException) as retry:
        await state.library.create(f.product.actor, state.bot.id, state.body)
    assert retry.value.status_code == 409
    assert (await state.library.listing(f.product.actor, state.bot.id)).items == []


async def test_only_configurers_manage_secrets_and_never_read_values(credentials):
    f = credentials
    state = await configured(f)
    with pytest.raises(HTTPException) as denied:
        await state.library.listing(state.member, state.bot.id)
    assert denied.value.status_code == 403
    current = await f.product.database.bots.read(f.product.actor, state.bot.id)
    await f.product.database.bots.set_member(f.product.actor, state.bot.id, BotMemberEdit(
        revision=current.revision, username=state.member.username, permissions=BotPermissions(can_configure=True),
        acknowledge_history=True,
    ))
    view = await state.library.listing(state.member, state.bot.id)
    assert view.items == [state.secret]
    with pytest.raises(HTTPException):
        await f.product.database.bot_execution.open(state.member, state.bot.id)
    replaced = await state.library.change(state.member, state.bot.id, state.secret.id, BotSecretReplace(
        bot_revision=view.revision, revision=state.secret.revision, value=SecretStr("replacement-synthetic-value"),
    ))
    assert replaced.revision == 2 and "replacement-synthetic" not in replaced.model_dump_json()


async def test_replacement_revocation_and_other_bot_identity_reject_old_handles(credentials):
    f = credentials
    state = await configured(f)
    request = await handle(f, state.secret)
    view = await state.library.listing(f.product.actor, state.bot.id)
    body = BotSecretReplace(bot_revision=view.revision, revision=state.secret.revision, value=SecretStr("new-synthetic-value"))
    replaced = await state.library.change(f.product.actor, state.bot.id, state.secret.id, body)
    with pytest.raises(HTTPException):
        await f.service.materialize(f.scope, [request["request_id"]])
    with pytest.raises(HTTPException) as stale:
        await state.library.change(f.product.actor, state.bot.id, state.secret.id, body)
    assert stale.value.status_code == 409
    other = (await f.product.database.bots.create(f.product.actor, BotCreate(name="Other", request_key="another-bot"))).bot
    with pytest.raises(HTTPException) as crossing:
        await state.library.change(f.product.actor, other.id, state.secret.id, BotSecretRemove(
            bot_revision=other.revision, revision=replaced.revision,
        ))
    assert crossing.value.status_code == 404
    fresh = await handle(f, replaced, "fresh-key-use")
    assert json.loads((await f.service.materialize(f.scope, [fresh["request_id"]]))[0]["value"]) == {
        "RELEASE_API_KEY": "new-synthetic-value",
    }
    view = await state.library.listing(f.product.actor, state.bot.id)
    await state.library.change(f.product.actor, state.bot.id, state.secret.id, BotSecretRemove(
        bot_revision=view.revision, revision=replaced.revision,
    ))
    with pytest.raises(HTTPException):
        await f.service.materialize(f.scope, [fresh["request_id"]])


async def test_restart_preserves_bot_secret_but_old_work_cannot_materialize(credentials):
    f = credentials
    state = await configured(f)
    request = await handle(f, state.secret)
    current = await f.product.database.bots.read(f.product.actor, state.bot.id)
    await f.product.database.bots.control(f.product.actor, state.bot.id, BotControl(
        revision=current.revision, action="restart",
    ))
    assert (await state.library.listing(f.product.actor, state.bot.id)).items == [state.secret]
    with pytest.raises((HTTPException, PermissionError)):
        await f.service.materialize(f.scope, [request["request_id"]])


async def test_missing_bot_key_never_creates_a_personal_credential_request(credentials):
    f = credentials
    await configured(f)
    with pytest.raises(HTTPException) as absent:
        await f.service.request(f.scope, f.scope.root_run_id, "missing", CredentialRequest(
            provider="generic", name="not-configured", reason="Read service status.", request_key="missing-secret",
        ))
    assert absent.value.status_code == 409
    async with f.product.database.sessions() as db:
        assert not list(await db.scalars(select(ProductCredentialRequest)))


async def test_bot_secret_http_has_current_auth_csrf_and_value_free_errors(credentials, runtime, monkeypatch):
    from test_product_credential_api import assembled_client

    f = credentials
    state = await configured(f)
    async with assembled_client(f, runtime, monkeypatch) as client:
        path = f"/api/bots/{state.bot.id}/secrets"
        response = await client.get(path)
        assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
        assert response.json() == (await state.library.listing(f.product.actor, state.bot.id)).model_dump()
        invalid = await client.post(path, json={
            "bot_revision": response.json()["revision"], "request_key": "other-key",
            "key": "PATH", "value": "synthetic-private-input", "unexpected": "synthetic-private-input",
        })
        assert invalid.status_code == 422 and "synthetic-private-input" not in invalid.text
        refused = await client.post(path, headers={"X-CSRF-Token": "wrong"}, json={
            "bot_revision": response.json()["revision"], "request_key": "other-key",
            "key": "OTHER_API_KEY", "value": "synthetic-private-input",
        })
        assert refused.status_code == 403
    async with assembled_client(f, runtime, monkeypatch, sub="bot-member", email="member@example.test") as client:
        response = await client.get(path)
        assert response.status_code == 403 and state.secret.id not in response.text


@pytest.mark.parametrize("key", ["HOME", "PATH", "PYTHONPATH", "MOYAI_TOKEN", "LD_PRELOAD"])
def test_runtime_environment_cannot_be_overwritten(key):
    with pytest.raises(ValidationError):
        BotSecretCreate(bot_revision=1, request_key="safe-create", key=key, value=SecretStr("synthetic-value"))
