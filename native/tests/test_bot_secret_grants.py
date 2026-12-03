"""Real PostgreSQL and canonical broker; supplementary to actual-app E2E."""

import asyncio
import json
import os
from dataclasses import replace
from datetime import datetime
from types import SimpleNamespace
from uuid import uuid4

import pytest
from app.credentials import CredentialRequest, ListCredentials
from fastapi import HTTPException
from pydantic import SecretStr
from sqlalchemy import select, text
from test_bot_inference import shared_bot
from test_bot_promises import commitment, wake_turn
from test_delegated_sessions import finish
from test_product_credential_execution import admitted_product, credentials, product_database

from moyai.bot_authority import BotSecretAuthority
from moyai.bot_contracts import BotCreate, BotMemberEdit, BotMemberRemove, BotPermissions
from moyai.bot_models import BotChange
from moyai.bot_resource_models import BotSecretGrant
from moyai.bot_secret_grants import BotSecretGrantAdd, BotSecretGrantRevoke
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.product_secrets import ProductSaveSecret

__all__ = ["admitted_product", "credentials", "product_database"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


async def secret(f, actor, **changes):
    principal = await f.product.adapter.current(actor.id)
    async with f.product.database.sessions.begin() as db:
        await f.service.writer(db)
        return await f.service.insert_secret(db, principal, f.session.id, ProductSaveSecret(
            provider="generic", name="release-token", label="Release token",
            scope="personal", lifetime="persistent", client_id=uuid4().hex,
            value=SecretStr('{"RELEASE_TOKEN":"synthetic-granted-secret"}'),
        ).model_copy(update=changes))


async def ready(f):
    member, bot = await shared_bot(f)
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Ready.")
    saved = await secret(f, member)
    current = await f.product.database.bots.read(member, bot.id)
    body = BotSecretGrantAdd(
        bot_revision=current.revision, secret_id=saved["id"], secret_revision=saved["revision"], acknowledge_access=True,
    )
    return SimpleNamespace(member=member, bot=bot, secret=saved, body=body, grants=f.vault.bot_grants)


async def fresh(f, state, *, actor=None):
    turn = await f.product.database.bot_execution.submit(actor or state.member, state.bot.id, NewMessage(
        prompt="Use the granted release access.", request_key=uuid4().hex,
    ))
    assert (await f.product.database.claim_next()).id == turn.id
    f.scope = (await f.product.database.admission.prepare(turn.id)).scope
    return f.scope


async def handle(f, identity, *, key="grant-use"):
    return await f.service.request(f.scope, f.scope.root_run_id, key, CredentialRequest(
        provider="generic", name="release-token", secret_id=identity, reason="Use the granted release token.",
        request_key=key,
    ))


@pytest.mark.parametrize("child", [False, True])
async def test_giver_can_use_member_grants_once_for_other_senders_and_children(credentials, child):
    f = credentials
    state = await ready(f)
    before = f.scope
    granted = await state.grants.add(state.member, state.bot.id, state.body)
    assert before.bot.secrets == []
    with pytest.raises(HTTPException) as hidden:
        await state.grants.list(state.member, state.bot.id)
    assert hidden.value.status_code == 403
    assert [item.id for item in (await state.grants.given(state.member)).items] == [granted.id]
    await fresh(f, state, actor=f.product.actor)
    assert f.scope.bot.secrets == [BotSecretAuthority(granted.id, granted.revision)]
    if child:
        delegated = await DelegationService(f.product.database).start(f.scope, "child", "Use the granted access.")
        turn = await f.product.database.claim_next()
        assert turn.session_id == delegated["session_id"]
        f.scope = (await f.product.database.admission.prepare(turn.id)).scope
    inventory = await f.service.inventory(f.scope, ListCredentials())
    assert [row["id"] for row in inventory["credentials"]] == [state.secret["id"]]
    request = await handle(f, state.secret["id"])
    assert json.loads((await f.service.materialize(f.scope, [request["request_id"]]))[0]["value"]) == {
        "RELEASE_TOKEN": "synthetic-granted-secret",
    }
    with pytest.raises((PermissionError, HTTPException)):
        await f.service.inventory(before, ListCredentials())
    async with f.product.database.sessions() as db:
        row = await db.get(BotSecretGrant, granted.id)
        changes = list(await db.scalars(select(BotChange).where(BotChange.action == "grant_secret")))
        assert row.giver_id == state.member.id and f.scope.actor_id == f.product.actor.id
        assert not hasattr(row, "encrypted")
        assert len(changes) == 1 and changes[0].actor_id == state.member.id
        assert "synthetic-granted-secret" not in f.product.database.security.unseal(changes[0].detail).decode()
        assert "synthetic-granted-secret" not in json.dumps(inventory)


async def test_configurer_cannot_grant_another_persons_secret_or_skip_consent(credentials):
    f = credentials
    state = await ready(f)
    for actor, body, code in (
        (f.product.actor, state.body, 404),
        (state.member, state.body.model_copy(update={"acknowledge_access": False}), 409),
        (state.member, state.body.model_copy(update={"secret_revision": 9}), 409),
    ):
        with pytest.raises(HTTPException) as denied:
            await state.grants.add(actor, state.bot.id, body)
        assert denied.value.status_code == code
    async with f.product.database.sessions() as db:
        assert not list(await db.scalars(select(BotSecretGrant)))


async def test_adding_access_during_a_running_input_cannot_widen_its_saved_scope(credentials):
    from moyai.bot_execution_models import BotTurnAuthority

    f = credentials
    state = await ready(f)
    original = await fresh(f, state)
    async with f.product.database.sessions() as db:
        before = f.product.database.security.unseal((await db.get(BotTurnAuthority, original.turn_id)).authority)
    granted = await state.grants.add(state.member, state.bot.id, state.body)
    with pytest.raises(PermissionError, match="access or lifecycle changed"):
        await f.service.inventory(original, ListCredentials())
    with pytest.raises(PermissionError):
        await f.service.inventory(replace(original, bot=replace(
            original.bot, secrets=[BotSecretAuthority(granted.id, granted.revision)],
        )), ListCredentials())
    async with f.product.database.sessions() as db:
        assert before == f.product.database.security.unseal((await db.get(BotTurnAuthority, original.turn_id)).authority)


@pytest.mark.parametrize("change", [
    {"scope": "organization"}, {"lifetime": "session"}, {"provider": "openai"},
    {"format": "aws-sso"}, {"name": "slack-personal"}, {"expires_at": "2000-01-01"},
    {"revoked_at": "2026-01-01"}, {"invalid_reason": "invalid"},
])
async def test_grants_retain_canonical_credential_restrictions(credentials, change):
    f = credentials
    state = await ready(f)
    async with f.product.source.begin() as db:
        await db.execute(text(
            "UPDATE moyai.provider_secrets SET " + ",".join(key + "=:" + key for key in change) + " WHERE id=:id"
        ), {**change, "id": state.secret["id"]})
    with pytest.raises(HTTPException) as denied:
        await state.grants.add(state.member, state.bot.id, state.body)
    assert denied.value.status_code == 404


@pytest.mark.parametrize("change", ["secret_key", "secret_owner", "revoked", "expired", "giver_removed", "giver_disabled"])
async def test_live_revocation_prevents_decryption_and_new_admission_omits_dead_grants(credentials, change, monkeypatch):
    f = credentials
    state = await ready(f)
    await state.grants.add(state.member, state.bot.id, state.body)
    await fresh(f, state, actor=f.product.actor)
    request = await handle(f, state.secret["id"])
    async with f.product.source.begin() as db:
        if change == "giver_removed":
            await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": state.member.id})
        elif change != "giver_disabled":
            clause = {
                "secret_key": "name='another-key'", "secret_owner": "owner_id='somebody-else'",
                "revoked": "revoked_at='2026-01-01'", "expired": "expires_at='2000-01-01'",
            }[change]
            await db.execute(text("UPDATE moyai.provider_secrets SET " + clause + " WHERE id=:id"), {"id": state.secret["id"]})
    if change == "giver_disabled":
        async with f.product.database.sessions.begin() as db:
            from moyai.models import User
            (await db.get(User, state.member.id)).enabled = False
    def no_decryption(*_args):
        pytest.fail("Revoked authority must be rejected before decrypting a secret.")
    monkeypatch.setattr(f.vault.security, "decrypt", no_decryption)
    with pytest.raises((HTTPException, PermissionError)):
        await f.service.materialize(f.scope, [request["request_id"]])
    async with f.product.database.sessions.begin() as db:
        assert await state.grants.capture(db, state.bot.id) == []


async def test_value_rotation_follows_key_but_does_not_replace_an_existing_execution_handle(credentials):
    f = credentials
    state = await ready(f)
    granted = await state.grants.add(state.member, state.bot.id, state.body)
    await fresh(f, state)
    previous = await handle(f, state.secret["id"])
    async with f.product.database.sessions.begin() as db:
        await f.service.writer(db)
        await db.execute(text(
            "UPDATE moyai.provider_secrets SET encrypted=:value,revision=revision+1 WHERE id=:id"
        ), {"value": f.vault.security.encrypt('{"RELEASE_TOKEN":"rotated-synthetic-secret"}'), "id": state.secret["id"]})
    with pytest.raises(HTTPException, match="changed or expired"):
        await f.service.materialize(f.scope, [previous["request_id"]])
    current = await handle(f, state.secret["id"], key="rotated-grant-use")
    assert current["revision"] == 2
    assert json.loads((await f.service.materialize(f.scope, [current["request_id"]]))[0]["value"]) == {
        "RELEASE_TOKEN": "rotated-synthetic-secret",
    }
    assert (await state.grants.given(state.member)).items[0].status == "available"
    async with f.product.database.sessions.begin() as db:
        assert await state.grants.capture(db, state.bot.id) == [BotSecretAuthority(granted.id, 1)]


async def test_grant_never_crosses_bot_audience_or_captured_ceiling(credentials):
    f = credentials
    state = await ready(f)
    granted = await state.grants.add(state.member, state.bot.id, state.body)
    await fresh(f, state)
    references = f.scope.bot.secrets
    async with f.product.database.sessions.begin() as db:
        assert await state.grants.capture(db, state.bot.id, audience="slack:workspace:channel") == []
        for bot_id, refs, audience in (
            (state.bot.id, references, "slack:workspace:channel"),
            ("other-bot", references, "web"),
            (state.bot.id, references * 2, "web"),
        ):
            with pytest.raises(PermissionError):
                await state.grants.resolve(db, bot_id, refs, audience=audience)
        assert not await f.service.visible(db, state.secret, state.member.id, f.scope.session_id)
        assert not await f.service.visible(
            db, state.secret, state.member.id, f.scope.session_id,
            scope=replace(f.scope, bot=replace(f.scope.bot, secrets=[])),
        )
    with pytest.raises(PermissionError):
        await f.service.inventory(
            replace(f.scope, bot=replace(f.scope.bot, secrets=[BotSecretAuthority(granted.id, 99)])), ListCredentials(),
        )
    other = (await f.product.database.bots.create(
        state.member, BotCreate(name="Other private bot", request_key="other-secret-bot"),
    )).bot
    await fresh(f, SimpleNamespace(member=state.member, bot=other))
    with pytest.raises(HTTPException):
        await handle(f, state.secret["id"])


async def test_giver_can_revoke_after_membership_loss_and_regrant_never_revives_old_authority(credentials):
    f = credentials
    state = await ready(f)
    granted = await state.grants.add(state.member, state.bot.id, state.body)
    current = await f.product.database.bots.read(f.product.actor, state.bot.id)
    await f.product.database.bots.remove_member(f.product.actor, state.bot.id, BotMemberRemove(
        revision=current.revision, user_id=state.member.id,
    ))
    assert [item.id for item in (await state.grants.given(state.member)).items] == [granted.id]
    removed = await state.grants.revoke(state.member, state.bot.id, granted.id, BotSecretGrantRevoke(revision=1))
    assert removed.status == "revoked" and removed.revision == 2
    current = await f.product.database.bots.read(f.product.actor, state.bot.id)
    principal = await f.product.adapter.current(state.member.id)
    await f.product.database.bots.set_member(f.product.actor, state.bot.id, BotMemberEdit(
        revision=current.revision, username=principal.email, permissions=BotPermissions(can_use=True),
        acknowledge_history=True,
    ))
    current = await f.product.database.bots.read(state.member, state.bot.id)
    renewed = await state.grants.add(state.member, state.bot.id, state.body.model_copy(update={
        "bot_revision": current.revision, "slack_allowed": True,
    }))
    assert renewed.id == granted.id and renewed.revision == 3
    async with f.product.database.sessions.begin() as db:
        with pytest.raises(PermissionError):
            await state.grants.resolve(db, state.bot.id, [BotSecretAuthority(granted.id, 1)])
        assert await state.grants.resolve(
            db, state.bot.id, [BotSecretAuthority(renewed.id, 3)], audience="slack:workspace:channel",
        ) == {state.secret["id"]}


async def test_share_permission_can_revoke_and_duplicate_grant_race_commits_once(credentials):
    f = credentials
    state = await ready(f)
    results = await asyncio.wait_for(asyncio.gather(*(
        state.grants.add(state.member, state.bot.id, state.body) for _ in range(2)
    ), return_exceptions=True), 10)
    assert sum(not isinstance(result, Exception) for result in results) == 1
    assert sum(isinstance(result, HTTPException) and result.status_code == 409 for result in results) == 1
    granted = (await state.grants.list(f.product.actor, state.bot.id))[0]
    assert granted.can_revoke
    removed = await state.grants.revoke(f.product.actor, state.bot.id, granted.id, BotSecretGrantRevoke(revision=1))
    assert removed.status == "revoked"


async def test_captured_secret_requires_its_original_broker(credentials):
    f = credentials
    state = await ready(f)
    await state.grants.add(state.member, state.bot.id, state.body)
    await fresh(f, state)
    f.product.database.bot_secret_grants = None
    with pytest.raises(PermissionError, match="broker is unavailable"):
        await f.product.database.authorize_scope(f.scope)


async def test_failed_audit_rolls_back_reference_and_bot_revision(credentials, monkeypatch):
    f = credentials
    state = await ready(f)
    before = await f.product.database.bots.read(state.member, state.bot.id)

    async def fail(*_args):
        raise RuntimeError("Injected audit persistence failure")

    monkeypatch.setattr(state.grants, "_audit", fail)
    with pytest.raises(RuntimeError, match="audit persistence"):
        await state.grants.add(state.member, state.bot.id, state.body)
    after = await f.product.database.bots.read(state.member, state.bot.id)
    assert after.revision == before.revision
    async with f.product.database.sessions() as db:
        assert not list(await db.scalars(select(BotSecretGrant)))


async def test_promise_wake_preserves_original_secret_ceiling_after_new_grant(credentials):
    f = credentials
    state = await ready(f)
    await state.grants.add(state.member, state.bot.id, state.body)
    await fresh(f, state)
    _, _, _, _, promise = await commitment(f.runtime, state.member, bot=state.bot, scope=f.scope)
    original = f.scope.bot.secrets
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Will check later.")
    another = await secret(f, state.member, name="other-release-token")
    current = await f.product.database.bots.read(state.member, state.bot.id)
    extra = await state.grants.add(state.member, state.bot.id, BotSecretGrantAdd(
        bot_revision=current.revision, secret_id=another["id"], secret_revision=1, acknowledge_access=True,
    ))
    service = f.product.database.bot_promises
    await service.wakes.step(promise.id, datetime.fromisoformat(promise.due_at))
    turn = await wake_turn(f.runtime, promise)
    async with f.product.database.sessions.begin() as db:
        authority, _ = await f.product.database.bot_execution.authorize(db, turn)
        assert authority.secrets == original
        with pytest.raises(PermissionError, match="cannot expand"):
            await service.wakes.authorize(db, turn, replace(
                authority, secrets=[*original, BotSecretAuthority(extra.id, extra.revision)],
            ))
