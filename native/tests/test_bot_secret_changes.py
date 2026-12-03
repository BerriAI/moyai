"""Canonical SQL and SDK component checks; not actual-app/provider E2E."""

import asyncio
import json
from types import SimpleNamespace
from typing import Literal

import pytest
from app.credentials import CredentialRequest
from fastapi import HTTPException
from pydantic import SecretStr, ValidationError
from sqlalchemy import select, text
from test_bot_secret_grants import fresh
from test_bot_secrets import configured
from test_delegated_sessions import finish
from test_product_credential_execution import admitted_product, credentials, product_database, pytestmark

from moyai.bot_contracts import BotControl, BotCreate, BotMemberEdit, BotPermissions
from moyai.bot_execution_models import BotInputReceipt
from moyai.bot_models import BotChange
from moyai.bot_resource_models import BotSecretRequestIndex
from moyai.bot_secret_changes import PREFIX, BotSecretChangeDecision, BotSecretChangeInput
from moyai.bot_secrets import BotSecretCreate, BotSecretReplace
from moyai.models import Event, Message, Turn

__all__ = ["admitted_product", "credentials", "product_database", "pytestmark"]
VALUE = "synthetic-chat-owned-key"


async def canonical_person(f, sub: str):
    from test_product_identity import google_cookie, request

    email = sub + "@example.test"
    async with f.product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.users VALUES (:id,'google',:email,'Key member',NULL,'c','u')"
        ), {"id": "google:" + sub, "email": email})
    cookie, _ = google_cookie(f.product.adapter, sub=sub, email=email)
    principal = await f.product.adapter.authenticate(request(cookie))
    async with f.product.database.sessions.begin() as db:
        return await f.product.adapter.project_native_user(db, principal)


async def requested(f, action: Literal["create", "replace", "remove"] = "create", *, private=False):
    if private:
        await finish(f.runtime, SimpleNamespace(scope=f.scope), "Ready.")
        bot = (await f.product.database.bots.create(
            f.product.actor, BotCreate(name="Private key helper", request_key="private-key-helper"),
        )).bot
        library = f.vault.bot_secrets
        secret = await library.create(f.product.actor, bot.id, BotSecretCreate(
            bot_revision=bot.revision, request_key="private-existing-key", key="RELEASE_API_KEY", value=SecretStr("original-key"),
        ))
        state = SimpleNamespace(bot=bot, member=f.product.actor, library=library, secret=secret)
        await fresh(f, state)
    else:
        state = await configured(f)
    f.scope.bot_clarifications = f.scope.bot_coordinator_events = True
    state.changes = f.vault.bot_secrets.changes
    state.request = BotSecretChangeInput(
        action=action, key="OTHER_API_KEY" if action == "create" else "RELEASE_API_KEY",
        reason="Use the release service for this task.",
    )
    await state.changes.request(f.scope, f.scope.root_run_id, state.request)
    async with f.product.database.sessions() as db:
        state.event_id = await db.scalar(select(Event.id).where(Event.identity == PREFIX + f.scope.turn_id))
    return state


async def record(f, state):
    async with f.product.database.sessions() as db:
        return state.changes._load(await db.get(Event, state.event_id))


async def decision(f, state, *, actor=None, decline=False):
    view = await state.changes.review(actor or f.product.actor, state.event_id)
    return BotSecretChangeDecision(
        revision=view.revision, bot_revision=view.bot_revision, decision="decline" if decline else "save",
        acknowledge_access=not decline,
        value=SecretStr(VALUE) if not decline and state.request.action != "remove" else None,
    )


async def save(f, state, **kwargs):
    body = await decision(f, state, **kwargs)
    await state.changes.decide(kwargs.get("actor") or f.product.actor, state.event_id, body)
    return body


@pytest.mark.parametrize("action", ["create", "replace", "remove"])
async def test_save_and_fresh_continuation_keep_editor_distinct_from_requester(credentials, action):
    f = credentials
    state = await requested(f, action)
    original = f.scope
    body = await save(f, state)
    value = await record(f, state)
    assert value.state == "saved" and value.continuation == "pending"
    assert value.result.editor_id == f.product.actor.id != original.actor_id
    assert await state.changes.apply(state.event_id) is None
    with pytest.raises(HTTPException, match="changed or expired"):
        await state.changes.decide(f.product.actor, state.event_id, body)
    async with f.product.database.sessions() as db:
        changes = list(await db.scalars(select(BotChange).where(
            BotChange.bot_id == state.bot.id, BotChange.action == "secret_" + {"create": "created", "replace": "replaced", "remove": "removed"}[action],
        )))
        assert changes[-1].actor_id == f.product.actor.id
        assert all(VALUE not in f.product.database.security.unseal(change.detail).decode() for change in changes)
        event = await db.get(Event, state.event_id)
        assert VALUE not in f.product.database.security.unseal(event.content).decode()
        assert await db.scalar(text(
            "SELECT count(*) FROM moyai.credential_audit WHERE secret_id=:id AND action=:action"
        ), {"id": value.result.secret_id, "action": "secret_" + {"create": "created", "replace": "replaced", "remove": "removed"}[action]}) == 1
    await finish(f.runtime, SimpleNamespace(scope=original), "Waiting for the key.")
    results = await asyncio.gather(*(state.changes.apply(state.event_id) for _ in range(3)))
    following, = [turn for turn in results if turn is not None]
    assert following.actor_id == original.actor_id and following.connector_budget_root == original.turn_id
    async with f.product.database.sessions() as db:
        authority = await f.product.database.bot_execution.saved(db, following)
        receipt = await db.get(BotInputReceipt, authority.input_id)
        assert receipt.source == "secret_change" and receipt.parent_turn_id == original.turn_id
        message = await db.scalar(select(Message).where(Message.identity == "user:" + following.id))
        assert message.role == "system" and message.author_id is None and VALUE not in message.content
        assert not (await db.get(BotSecretRequestIndex, state.event_id)).active
    assert (await f.product.database.claim_next()).id == following.id
    f.scope = (await f.product.database.admission.prepare(following.id)).scope
    async with f.product.database.sessions() as db:
        assert await f.product.database.human_origin(db, f.scope) == original.turn_id
    if action != "remove":
        access = await f.service.request(f.scope, f.scope.root_run_id, "use-chat-key", CredentialRequest(
            provider="generic", name=state.request.key.lower(), secret_id=value.result.secret_id,
            reason="Use the requested service.", request_key="use-chat-key",
        ))
        assert json.loads((await f.service.materialize(f.scope, [access["request_id"]]))[0]["value"]) == {
            state.request.key: VALUE,
        }


async def test_can_use_proposal_never_grants_configuration_or_personal_review_authority(credentials):
    from test_bot_secret_requests import request_body

    from moyai.bot_secret_requests import PREFIX as PERSONAL_PREFIX

    f = credentials
    state = await requested(f)
    with pytest.raises(HTTPException):
        await state.changes.review(state.member, state.event_id)
    with pytest.raises(HTTPException):
        await state.changes.decide(state.member, state.event_id, await decision(f, state))
    assert (await f.vault.bot_grants.requests.listing(state.member)).items == []
    with pytest.raises(HTTPException) as hidden:
        await f.vault.bot_grants.requests.review(state.member, state.event_id)
    assert hidden.value.status_code == 404
    view = await state.changes.review(f.product.actor, state.event_id)
    assert view.can_decide
    assert set(view.model_dump()).isdisjoint({"requester_grant", "secret_id", "result", "parent_authority_digest"})
    await f.vault.bot_grants.requests.request(f.scope, f.scope.root_run_id, request_body())
    async with f.product.database.sessions() as db:
        personal_id = await db.scalar(select(Event.id).where(Event.identity == PERSONAL_PREFIX + f.scope.turn_id))
    with pytest.raises(HTTPException) as other_domain:
        await state.changes.review(f.product.actor, personal_id)
    assert other_domain.value.status_code == 404
    assert [item.id for item in (await state.changes.listing(f.product.actor, state.bot.id)).items] == [state.event_id]
    bot = await f.product.database.bots.read(f.product.actor, state.bot.id)
    await f.product.database.bots.set_member(f.product.actor, state.bot.id, BotMemberEdit(
        revision=bot.revision, user_id=state.member.id, permissions=BotPermissions(can_use=True, can_configure=True),
        acknowledge_history=True,
    ))
    # The old request cannot silently approve a different bot revision.
    assert not (await state.changes.review(state.member, state.event_id)).can_decide


@pytest.mark.parametrize("revoke", [False, True])
async def test_configure_only_editor_is_rechecked_and_never_becomes_the_requester(credentials, revoke):
    f = credentials
    state = await configured(f)
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Ready.")
    editor = await canonical_person(f, "key-editor")
    bot = await f.product.database.bots.read(f.product.actor, state.bot.id)
    await f.product.database.bots.set_member(f.product.actor, bot.id, BotMemberEdit(
        revision=bot.revision, user_id=editor.id, permissions=BotPermissions(can_configure=True),
        acknowledge_history=True,
    ))
    with pytest.raises(HTTPException):
        await f.product.database.bot_execution.open(editor, bot.id)
    await fresh(f, state)
    f.scope.bot_clarifications = f.scope.bot_coordinator_events = True
    state.changes = f.vault.bot_secrets.changes
    state.request = BotSecretChangeInput(action="create", key="OTHER_API_KEY", reason="Connect the release service.")
    await state.changes.request(f.scope, f.scope.root_run_id, state.request)
    async with f.product.database.sessions() as db:
        state.event_id = await db.scalar(select(Event.id).where(Event.identity == PREFIX + f.scope.turn_id))
    body = await decision(f, state, actor=editor)
    if revoke:
        async with f.product.source.begin() as db:
            await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": editor.id})
        with pytest.raises((PermissionError, HTTPException)):
            await state.changes.decide(editor, state.event_id, body)
        assert (await record(f, state)).state == "pending"
        return
    await state.changes.decide(editor, state.event_id, body)
    value = await record(f, state)
    assert value.result.editor_id == editor.id != f.scope.actor_id
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Waiting.")
    following = await state.changes.apply(state.event_id)
    assert following is not None and following.actor_id == state.member.id


@pytest.mark.parametrize("after_save", [False, True])
@pytest.mark.parametrize("closure", ["stop", "recycle"])
async def test_closure_cancels_only_uncommitted_change_and_never_erases_saved_result(credentials, after_save, closure):
    f = credentials
    state = await requested(f)
    if after_save:
        await save(f, state)
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Waiting.")
    if closure == "stop":
        await f.product.database.stop(state.member, f.scope.session_id)
    else:
        bot = await f.product.database.bots.read(f.product.actor, state.bot.id)
        await f.product.database.bots.control(f.product.actor, bot.id, BotControl(revision=bot.revision, action="restart"))
    assert await state.changes.apply(state.event_id) is None
    result = await record(f, state)
    assert result.state == ("saved" if after_save else "stale")
    assert result.continuation == ("suppressed" if after_save else None)
    async with f.product.database.sessions() as db:
        saved = await state.changes._target(db, state.bot.id, state.request.key)
        assert bool(saved) == after_save
        assert not (await db.get(BotSecretRequestIndex, state.event_id)).active
    with pytest.raises((HTTPException, PermissionError)):
        await save(f, state)


@pytest.mark.parametrize("after_save", [False, True])
@pytest.mark.parametrize("change", ["expiry", "rotation"])
async def test_expiry_or_later_rotation_preserves_saved_decision_without_replaying_it(credentials, after_save, change):
    f = credentials
    state = await requested(f, "replace")
    body = await decision(f, state)
    if after_save:
        await state.changes.decide(f.product.actor, state.event_id, body)
    committed = (await record(f, state)).result
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Waiting.")
    expected_value = VALUE if after_save else "synthetic-bot-secret-value"
    if change == "rotation":
        inventory = await state.library.listing(f.product.actor, state.bot.id)
        secret, = inventory.items
        expected_value = "synthetic-later-rotation"
        await state.library.change(f.product.actor, state.bot.id, secret.id, BotSecretReplace(
            bot_revision=inventory.revision, revision=secret.revision, value=SecretStr(expected_value),
        ))
    else:
        async with f.product.database.sessions.begin() as db:
            event = await db.get(Event, state.event_id)
            value = state.changes._load(event)
            value.expires_at = "2000-01-01T00:00:00+00:00"
            event.content = f.product.database.security.seal(value.model_dump_json())
    with pytest.raises((HTTPException, PermissionError)):
        await state.changes.decide(f.product.actor, state.event_id, body)
    assert await state.changes.apply(state.event_id) is None
    assert await state.changes.apply(state.event_id) is None
    result = await record(f, state)
    assert result.state == ("saved" if after_save else "stale")
    assert result.result == committed
    assert result.continuation == ("suppressed" if after_save else None)
    async with f.product.database.sessions() as db:
        saved = await f.service.secret(db, state.secret.id)
        assert json.loads(f.vault.security.decrypt(saved["encrypted"])) == {state.request.key: expected_value}
        assert not (await db.get(BotSecretRequestIndex, state.event_id)).active
        assert not list(await db.scalars(select(Turn.id).where(Turn.status == "queued")))
        replacements = await db.scalar(text(
            "SELECT count(*) FROM moyai.credential_audit WHERE secret_id=:id AND action='secret_replaced'"
        ), {"id": state.secret.id})
        assert replacements == int(after_save) + int(change == "rotation")


async def test_submit_first_is_atomic_with_audit_and_stop_preserves_the_saved_key(credentials, monkeypatch):
    f = credentials
    state = await requested(f)
    body = await decision(f, state)
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Waiting.")
    entered, release = asyncio.Event(), asyncio.Event()
    audit = state.changes.library._audit

    async def held(*args):
        await audit(*args)
        entered.set()
        await release.wait()

    monkeypatch.setattr(state.changes.library, "_audit", held)
    saving = asyncio.create_task(state.changes.decide(f.product.actor, state.event_id, body))
    await asyncio.wait_for(entered.wait(), 5)
    stopping = asyncio.create_task(f.product.database.stop(state.member, f.scope.session_id))
    try:
        await asyncio.sleep(.05)
        assert not stopping.done()
    finally:
        release.set()
    await asyncio.wait_for(asyncio.gather(saving, stopping), 10)
    value = await record(f, state)
    assert value.state == "saved" and value.continuation == "suppressed"
    assert await state.changes.apply(state.event_id) is None
    async with f.product.database.sessions() as db:
        assert await state.changes._target(db, state.bot.id, state.request.key) is not None


async def test_stop_first_rejects_secure_submission_without_writing_a_value(credentials, monkeypatch):
    f = credentials
    state = await requested(f)
    body = await decision(f, state)
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Waiting.")
    entered, release = asyncio.Event(), asyncio.Event()
    stop = f.product.database._stop_in

    async def held(*args, **kwargs):
        result = await stop(*args, **kwargs)
        entered.set()
        await release.wait()
        return result

    monkeypatch.setattr(f.product.database, "_stop_in", held)
    stopping = asyncio.create_task(f.product.database.stop(state.member, f.scope.session_id))
    await asyncio.wait_for(entered.wait(), 5)
    saving = asyncio.create_task(state.changes.decide(f.product.actor, state.event_id, body))
    try:
        await asyncio.sleep(.05)
        assert not saving.done()
    finally:
        release.set()
    await asyncio.wait_for(stopping, 10)
    with pytest.raises((HTTPException, PermissionError)):
        await asyncio.wait_for(saving, 10)
    assert (await record(f, state)).state == "stale"
    async with f.product.database.sessions() as db:
        assert await state.changes._target(db, state.bot.id, state.request.key) is None


async def test_audit_failure_rolls_back_key_revision_and_decision_together(credentials, monkeypatch):
    f = credentials
    state = await requested(f)
    body = await decision(f, state)
    audit = state.changes.library._audit

    async def fail(*_args):
        raise RuntimeError("Audit unavailable.")

    monkeypatch.setattr(state.changes.library, "_audit", fail)
    with pytest.raises(RuntimeError, match="Audit unavailable"):
        await state.changes.decide(f.product.actor, state.event_id, body)
    assert (await record(f, state)).state == "pending"
    async with f.product.database.sessions() as db:
        assert await state.changes._target(db, state.bot.id, state.request.key) is None
    monkeypatch.setattr(state.changes.library, "_audit", audit)
    await state.changes.decide(f.product.actor, state.event_id, body)
    assert (await record(f, state)).state == "saved"


async def test_recycle_keeps_independent_child_while_suppressing_old_coordinator_continuation(credentials):
    from moyai.delegation import DelegationService

    f = credentials
    state = await requested(f)
    parent = f.scope
    parent.agent_messages = parent.interactive_delegation = parent.background_delegation = True
    child = await DelegationService(f.product.database).start(parent, "child", "Collect release evidence.")
    child_turn = await f.product.database.claim_next()
    assert child_turn.session_id == child["session_id"]
    child_scope = (await f.product.database.admission.prepare(child_turn.id)).scope
    await save(f, state)
    await finish(f.runtime, SimpleNamespace(scope=parent), "Waiting.")
    bot = await f.product.database.bots.read(f.product.actor, state.bot.id)
    await f.product.database.bots.control(f.product.actor, bot.id, BotControl(revision=bot.revision, action="restart"))
    value = await record(f, state)
    assert value.state == "saved" and value.continuation == "suppressed"
    assert await state.changes.apply(state.event_id) is None
    async with f.product.database.sessions() as db:
        assert (await db.get(Turn, child_turn.id)).status == "running"
        await f.product.database.authorize_scope(child_scope, db=db)


@pytest.mark.parametrize("private", [False, True])
async def test_only_creator_private_removal_is_automatic(credentials, private):
    f = credentials
    state = await requested(f, "remove", private=private)
    assert (await record(f, state)).state == ("ready" if private else "pending")
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Preparing.")
    following = await state.changes.apply(state.event_id)
    assert (following is not None) == private
    async with f.product.database.sessions() as db:
        saved = await f.service.secret(db, state.secret.id)
        assert bool(saved["revoked_at"]) == private
    if private:
        result = await record(f, state)
        assert result.result.editor_id == f.product.actor.id


async def test_new_shared_audience_prevents_private_automatic_removal(credentials):
    f = credentials
    state = await requested(f, "remove", private=True)
    # A source from a shared bot invalidates the privacy proof even if the
    # direct requester remains the owner. Existing private_bots tests exercise
    # the full peer/Slack traversal; a direct added member covers this adapter.
    member = await canonical_person(f, "new-key-member")
    bot = await f.product.database.bots.read(f.product.actor, state.bot.id)
    await f.product.database.bots.set_member(f.product.actor, bot.id, BotMemberEdit(
        revision=bot.revision, user_id=member.id, permissions=BotPermissions(can_use=True), acknowledge_history=True,
    ))
    assert await state.changes.apply(state.event_id) is None
    assert (await record(f, state)).state == "stale"
    async with f.product.database.sessions() as db:
        assert not (await f.service.secret(db, state.secret.id))["revoked_at"]


async def test_personal_and_bot_owned_intents_share_the_original_input_limit(credentials, monkeypatch):
    from test_bot_secret_requests import request_body

    from moyai import bot_configuration_proposals

    f = credentials
    state = await requested(f)
    monkeypatch.setattr(bot_configuration_proposals, "MAX_PER_INPUT", 1)
    with pytest.raises(HTTPException, match="configuration request limit"):
        await f.vault.bot_grants.requests.request(f.scope, f.scope.root_run_id, request_body())
    async with f.product.database.sessions() as db:
        assert list(await db.scalars(select(BotSecretRequestIndex.event_id))) == [state.event_id]


@pytest.mark.parametrize("tamper", ["root", "parent_digest", "result"])
async def test_saved_continuation_rejects_replaced_lineage_or_decision(credentials, tamper):
    f = credentials
    state = await requested(f)
    await save(f, state)
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Waiting.")
    following = await state.changes.apply(state.event_id)
    assert following is not None
    async with f.product.database.sessions.begin() as db:
        event = await db.get(Event, state.event_id)
        value = state.changes._load(event)
        if tamper == "root":
            value.root_turn_id = "another-original-input"
        elif tamper == "parent_digest":
            value.parent_authority_digest = "0" * 64
        else:
            assert value.result is not None
            value.result.editor_id = "another-editor"
        event.content = f.product.database.security.seal(value.model_dump_json())
    async with f.product.database.sessions() as db:
        with pytest.raises(PermissionError, match="requester, source or lineage"):
            await f.product.database.bot_execution.saved(db, following)


async def test_request_retries_are_stable_and_sdk_schema_never_accepts_a_value(credentials):
    f = credentials
    state = await requested(f)
    assert await state.changes.request(f.scope, f.scope.root_run_id, state.request) == (await record(f, state)).reason
    with pytest.raises(HTTPException, match="another bot secret"):
        await state.changes.request(f.scope, f.scope.root_run_id, state.request.model_copy(update={"key": "DIFFERENT_KEY"}))
    with pytest.raises(ValidationError):
        BotSecretChangeInput.model_validate({**state.request.model_dump(), "value": VALUE})
    await save(f, state, decline=True)
    assert (await record(f, state)).state == "declined"
    assert await state.changes.apply(state.event_id) is None


async def test_sdk_output_records_intent_without_a_deferred_secure_input_or_child(credentials):
    from pydantic_ai import Agent, Conversation, DeferredToolRequests
    from pydantic_ai.messages import ModelResponse, ToolCallPart
    from pydantic_ai.models.function import FunctionModel

    from moyai.bot_secret_tools import BotSecretTools
    from moyai.bot_tool_placement import BotToolPlacement
    from moyai.contracts import RunScope

    f = credentials
    state = await configured(f)
    f.scope.bot_clarifications = f.scope.bot_coordinator_events = True
    capability = BotSecretTools(f.vault.bot_grants.requests, f.vault.bot_secrets.changes)

    def model(_messages, info):
        tool, = [tool for tool in info.output_tools if tool.name == "bot_secret_change"]
        assert "value" not in json.dumps(tool.parameters_json_schema)
        return ModelResponse(parts=[ToolCallPart(
            "bot_secret_change", {"request": {
                "action": "create", "key": "OTHER_API_KEY", "reason": "Configure the requested service.",
            }}, tool_call_id="key-proposal",
        )])

    agent = Agent(
        FunctionModel(model), deps_type=RunScope,
        output_type=[str, DeferredToolRequests, *capability.outputs], capabilities=[BotToolPlacement(), capability],
    )
    result = await agent.run("Connect the service.", deps=f.scope, conversation=Conversation(), run_id=f.scope.root_run_id)
    assert isinstance(result.output, str) and "Can configure" in result.output
    async with f.product.database.sessions() as db:
        assert len(list(await db.scalars(select(BotSecretRequestIndex)))) == 1
        assert await f.vault.bot_secrets.changes._target(db, state.bot.id, "OTHER_API_KEY") is None


async def test_dispatch_routes_owned_and_personal_requests_to_their_own_domains(credentials, monkeypatch):
    from moyai.bot_configuration_dispatch import BotConfigurationDispatch

    f = credentials
    state = await requested(f)
    await save(f, state)
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Waiting.")

    async def wrong_domain(_identity):
        pytest.fail("A bot-owned change was sent to the personal-consent parser.")

    monkeypatch.setattr(f.vault.bot_grants.requests, "apply", wrong_domain)
    await BotConfigurationDispatch().dispatch(f.product.database)
    assert (await record(f, state)).continuation == "queued"
    async with f.product.database.sessions() as db:
        assert len(list(await db.scalars(select(Turn).where(Turn.status == "queued")))) == 1


async def test_secure_http_requires_configurer_csrf_and_suppresses_input_in_errors(credentials, runtime, monkeypatch):
    from test_product_credential_api import assembled_client

    f = credentials
    state = await requested(f)
    async with assembled_client(f, runtime, monkeypatch) as client:
        path = f"/api/bot-secret-changes/{state.event_id}"
        view = await client.get(path)
        assert view.status_code == 200 and view.headers["cache-control"] == "no-store"
        body = (await decision(f, state)).model_dump(mode="json")
        body["value"] = VALUE
        invalid = await client.post(path + "/decide", json={**body, "unexpected": VALUE})
        assert invalid.status_code == 422 and VALUE not in invalid.text
        denied = await client.post(path + "/decide", headers={"X-CSRF-Token": "wrong"}, json=body)
        assert denied.status_code == 403
        saved = await client.post(path + "/decide", json=body)
        assert saved.status_code == 200 and saved.json()["state"] == "saved" and VALUE not in saved.text
    async with assembled_client(f, runtime, monkeypatch, sub="bot-member", email="member@example.test") as client:
        denied = await client.get(path)
        assert denied.status_code == 403 and state.request.key not in denied.text
