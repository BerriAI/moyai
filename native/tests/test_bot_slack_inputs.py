"""Signed SDK intake through real native admission; no live Slack claim."""

import asyncio
import json
from dataclasses import replace

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy import delete, func, select, update
from test_bot_execution import authorize, share
from test_bot_resources import access, connection
from test_bot_slack_events import event, signed
from test_bot_slack_installations import configure, installed, pending, slack_sdk
from test_bots import person
from test_delegated_sessions import finish

from moyai.bot_contracts import BotControl, BotMemberEdit, BotMemberRemove, BotModelsEdit, BotPermissions
from moyai.bot_execution_models import BotInputReceipt, BotSession
from moyai.bot_memory import BotMemoryStore
from moyai.bot_memory_library import BotMemoryLibrary
from moyai.bot_models import BotSharedCoordinator, BotSharedMemory
from moyai.bot_resource_models import BotConnectionGrant
from moyai.bot_slack_contracts import BotSlackAction, BotSlackChannelSelection
from moyai.bot_slack_events import BotSlackEvents
from moyai.bot_slack_models import BotSlackApp, BotSlackThread
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.models import Session, SlackInbox, Turn, User

__all__ = ["slack_sdk"]


async def intake(database, bot_id, payload):
    assert (await BotSlackEvents(database).receive(bot_id, *signed(payload))).accepted
    async with database.sessions() as db:
        app = await db.get(BotSlackApp, bot_id)
        key = database.security.object_id(json.dumps([app.id, app.generation, payload["event_id"]]).encode())
        assert (await db.get(SlackInbox, key)).status in {"bot_pending", "bot_admitted"}
    return key


def message(*, kind="app_mention", channel="CPUBLIC1", stamp="1795900000.000001", root=None,
            user="UOWNER01", text="<@UBOT001> Help with this release.", event_id="EvTEST01", **changes):
    return event(event_id=event_id, event={
        "type": kind, "user": user, "channel": channel, "channel_type": "im" if channel.startswith("D") else "channel",
        "ts": stamp, "text": text, **({"thread_ts": root} if root else {}), **changes,
    })


@pytest_asyncio.fixture
async def bot_slack(runtime, actor, slack_sdk):
    view = await installed(runtime, actor)
    runtime.settings.slack_team_id = "TLOCAL01"
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == actor.id).values(slack_user_id="UOWNER01"))
        # Keep the historical isolated-thread contract under regression coverage.
        await db.execute(delete(BotSharedCoordinator).where(BotSharedCoordinator.bot_id == view.bot_id))
    return await runtime.database.bot_slack.select_channels(actor, view.bot_id, BotSlackChannelSelection(
        revision=view.revision, channel_ids=["CPUBLIC1"], acknowledge_channel_readers=True,
    ))


async def send(runtime, bot, payload):
    return await runtime.database.bot_slack_inputs.admit(await intake(runtime.database, bot.bot_id, payload))


@pytest.mark.parametrize("kind,channel", [("app_mention", "CPUBLIC1"), ("message", "DIRECT01")])
async def test_signed_mentions_and_dms_create_attributed_private_bot_threads(runtime, actor, bot_slack, kind, channel):
    turn = await send(runtime, bot_slack, message(kind=kind, channel=channel))
    authority, grants = await authorize(runtime, turn)
    assert turn.actor_id == actor.id and grants == []
    assert authority.payer_id == actor.id and authority.audience.startswith("slack:")
    assert authority.slack.channel_id == channel and authority.slack.user_id == "UOWNER01"
    async with runtime.database.sessions() as db:
        session = await db.get(Session, turn.session_id)
        link = await db.get(BotSession, session.id)
        assert session.owner_id == actor.id and session.surface == "bot" and session.visibility == "private"
        assert link.role == "slack" and link.audience == authority.audience
    assert await runtime.database.list_sessions(actor) == []
    with pytest.raises(HTTPException) as denied:
        await runtime.database.session(actor, turn.session_id)
    assert denied.value.status_code == 404
    assert (await runtime.database.claim_next()).id == turn.id
    prepared = await runtime.admission.prepare(turn.id)
    assert prepared.scope.bot == authority
    await finish(runtime, prepared, "A bot reply.")


async def test_duplicate_message_and_mention_envelopes_admit_one_turn(runtime, bot_slack):
    first = await intake(runtime.database, bot_slack.bot_id, message())
    second = await intake(runtime.database, bot_slack.bot_id, message(kind="message", event_id="EvSECOND"))
    results = await asyncio.gather(*(runtime.database.bot_slack_inputs.admit(key) for key in (first, second, first)))
    assert len({turn.id for turn in results}) == 1
    async with runtime.database.sessions() as db:
        for model in (BotInputReceipt, BotSlackThread, BotSession, Turn):
            assert await db.scalar(select(func.count()).select_from(model)) == 1
        assert list(await db.scalars(select(SlackInbox.status))) == ["bot_admitted", "bot_admitted"]


async def test_thread_replies_require_subscription_and_reuse_only_that_bot_thread(runtime, bot_slack):
    plain = message(kind="message", text="No mention.", stamp="1795900001.000001", event_id="EvPLAIN")
    assert await send(runtime, bot_slack, plain) is None
    root = await send(runtime, bot_slack, message())
    follow = await send(runtime, bot_slack, message(
        kind="message", text="And check the docs.", root="1795900000.000001",
        stamp="1795900002.000001", event_id="EvFOLLOW",
    ))
    assert follow.session_id == root.session_id and follow.id != root.id
    other = await send(runtime, bot_slack, message(stamp="1795900003.000001", event_id="EvROOT2"))
    assert other.session_id != root.session_id


async def test_existing_slack_threads_capture_changed_models_on_the_next_input(runtime, actor, bot_slack):
    root = await send(runtime, bot_slack, message())
    runtime.settings.model_catalog = "coordinator,child"
    models = await runtime.database.bots.models(actor, bot_slack.bot_id)
    await runtime.database.bots.set_models(actor, bot_slack.bot_id, BotModelsEdit(
        revision=models.revision, coordinator_model="coordinator", child_model="child",
    ))
    follow = await send(runtime, bot_slack, message(
        kind="message", text="Next task.", root="1795900000.000001",
        stamp="1795900002.000001", event_id="EvMODELS",
    ))
    assert root.model == "test" and follow.model == "coordinator"
    assert follow.session_id == root.session_id
    authority, _ = await authorize(runtime, follow)
    original, _ = await authorize(runtime, root)
    assert authority.child_model == "child" and original.child_model == "test"


@pytest.mark.parametrize("change", [
    {"channel": "CUNKNOWN"}, {"user": "UUNKNOWN"}, {"channel": "GPRIVATE1"},
])
async def test_unselected_channels_and_unlinked_senders_cannot_start_work(runtime, bot_slack, change):
    with pytest.raises((PermissionError, HTTPException)):
        await send(runtime, bot_slack, message(**change))
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(Turn)))
        assert not list(await db.scalars(select(BotSlackThread)))


@pytest.mark.parametrize("change", [
    {"subtype": "message_changed"}, {"bot_id": "BOTHER01"}, {"is_ext_shared_channel": True},
])
async def test_bot_messages_edits_and_external_shared_channels_are_ignored(runtime, bot_slack, change):
    assert await send(runtime, bot_slack, message(**change)) is None
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(Turn)))


async def test_shared_sender_uses_only_slack_consented_bot_accounts(runtime, actor, bot_slack):
    member = await person(runtime)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == member.id).values(slack_user_id="UMEMBER1"))
    source = await connection(runtime, actor)
    excluded = await runtime.database.bot_resources.add(actor, bot_slack.bot_id, access(
        source, revision=bot_slack.revision,
    ))
    # A pre-migration grant is just as restricted as a new web-only grant.
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(BotConnectionGrant).where(BotConnectionGrant.id == excluded.id).values(slack_allowed=None))
    allowed_source = await connection(runtime, actor)
    allowed = await runtime.database.bot_resources.add(actor, bot_slack.bot_id, access(
        allowed_source, revision=bot_slack.revision + 1, slack_allowed=True,
    ))
    ambient = await connection(runtime, member)
    await share(runtime, actor, await runtime.database.bots.read(actor, bot_slack.bot_id), member)
    turn = await send(runtime, bot_slack, message(user="UMEMBER1"))
    authority, grants = await authorize(runtime, turn)
    assert turn.actor_id == member.id and authority.payer_id == actor.id
    assert [reference.id for reference in authority.resources] == [allowed.id]
    assert [grant.id for grant in grants] == [allowed_source.id]
    assert ambient.id not in turn.connections and source.id not in turn.connections
    with pytest.raises(PermissionError, match="not granted to Slack"):
        async with runtime.database.sessions.begin() as db:
            await runtime.database.bot_resources.resolve(db, bot_slack.bot_id, [
                replace(authority.resources[0], id=excluded.id),
            ], audience=authority.audience)


async def test_configure_permission_does_not_allow_slack_use(runtime, actor, bot_slack):
    member = await person(runtime)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == member.id).values(slack_user_id="UMEMBER1"))
    await runtime.database.bots.set_member(actor, bot_slack.bot_id, BotMemberEdit(
        revision=bot_slack.revision, username=member.username, permissions=BotPermissions(can_configure=True),
    ))
    with pytest.raises(HTTPException) as denied:
        await send(runtime, bot_slack, message(user="UMEMBER1"))
    assert denied.value.status_code == 403


@pytest.mark.parametrize("command", ["stop", "status", "/answer yes", "/model another"])
async def test_unimplemented_controls_are_never_reinterpreted_as_model_work(runtime, bot_slack, command):
    with pytest.raises(HTTPException) as unavailable:
        await send(runtime, bot_slack, message(kind="message", channel="DIRECT01", text=command))
    assert unavailable.value.status_code == 409
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(Turn)))


@pytest.mark.parametrize("change", ["pause", "archive", "disconnect", "relink", "workspace", "channel", "reinstall"])
async def test_original_slack_authority_is_revoked_by_source_or_lifecycle_changes(
    runtime, actor, bot_slack, slack_sdk, change,
):
    turn = await send(runtime, bot_slack, message())
    await authorize(runtime, turn)
    if change in {"pause", "archive"}:
        await runtime.database.bots.control(actor, bot_slack.bot_id, BotControl(
            revision=bot_slack.revision, action=change,
        ))
    elif change in {"disconnect", "reinstall"}:
        await runtime.database.bot_slack.disconnect(actor, bot_slack.bot_id, BotSlackAction(revision=bot_slack.revision))
        if change == "reinstall":
            view = await runtime.database.bot_slack.view(actor, bot_slack.bot_id)
            state = await pending(runtime, actor, view)
            await runtime.database.bot_slack.complete(actor, state, "code", "", "browser-one")
    elif change == "relink":
        async with runtime.database.sessions.begin() as db:
            await db.execute(update(User).where(User.id == actor.id).values(slack_user_id="UOTHER01"))
    elif change == "workspace":
        runtime.settings.slack_team_id = "TOTHER01"
    else:
        await runtime.database.bot_slack.select_channels(actor, bot_slack.bot_id, BotSlackChannelSelection(
            revision=bot_slack.revision, channel_ids=[],
        ))
    with pytest.raises((PermissionError, HTTPException)):
        await authorize(runtime, turn)


async def test_slack_child_inherits_source_and_cannot_be_read_or_messaged_from_web(runtime, actor, bot_slack):
    turn = await send(runtime, bot_slack, message())
    assert (await runtime.database.claim_next()).id == turn.id
    prepared = await runtime.admission.prepare(turn.id)
    child = await DelegationService(runtime.database).start(prepared.scope, "child", "Check the documentation.")
    child_turn = await runtime.database.claim_next()
    context = await runtime.admission.prepare(child_turn.id)
    assert context.scope.bot.slack == prepared.scope.bot.slack
    assert context.scope.bot.audience == prepared.scope.bot.audience
    assert context.scope.memory_namespace == prepared.scope.memory_namespace
    for operation in (
        runtime.database.session(actor, child["session_id"]),
        runtime.database.bot_execution.submit(actor, bot_slack.bot_id, NewMessage(
            prompt="Read this private Slack child.", request_key="bypass",
        ), session_id=child["session_id"]),
        runtime.admission.submit(actor, turn.session_id, NewMessage(prompt="Bypass", request_key="generic")),
    ):
        with pytest.raises(HTTPException):
            await operation
    await runtime.database.bot_slack.disconnect(actor, bot_slack.bot_id, BotSlackAction(revision=bot_slack.revision))
    with pytest.raises((PermissionError, HTTPException)):
        await runtime.database.authorize_scope(context.scope)


async def test_two_apps_cannot_share_the_same_slack_conversation_or_memory(runtime, actor, bot_slack, slack_sdk):
    second = await configure(runtime, actor, key="second", app_id="ATEST002")
    slack_sdk.oauth_overrides["app_id"] = "ATEST002"
    state = await pending(runtime, actor, second)
    await runtime.database.bot_slack.complete(actor, state, "code", "", "browser-one")
    second = await runtime.database.bot_slack.view(actor, second.bot_id)
    first_turn = await send(runtime, bot_slack, message(kind="message", channel="DIRECT01"))
    second_turn = await send(runtime, second, {**message(kind="message", channel="DIRECT01"), "api_app_id": "ATEST002"})
    assert first_turn.session_id != second_turn.session_id
    assert (await authorize(runtime, first_turn))[0].audience != (await authorize(runtime, second_turn))[0].audience


@pytest.mark.parametrize("legacy", [True, False])
async def test_bot_memory_sharing_uses_creation_policy_across_admitted_slack_and_web(runtime, actor, bot_slack, legacy):
    if legacy:
        async with runtime.database.sessions.begin() as db:
            await db.execute(delete(BotSharedMemory).where(BotSharedMemory.bot_id == bot_slack.bot_id))
    turn = await send(runtime, bot_slack, message(kind="message", channel="DIRECT01"))
    assert (await runtime.database.claim_next()).id == turn.id
    first = await runtime.admission.prepare(turn.id)
    memory = BotMemoryStore(runtime.database, runtime.stores.memory, first.scope)
    await memory.write(memory.prefix + "MEMORY.md", "Release review is Friday.", expected_version=None)
    await finish(runtime, first, "Saved the release note.")
    for channel in ("DIRECT01", "DIRECT02", None):
        follow = await send(runtime, bot_slack, message(
            kind="message", channel=channel, stamp="1795900001.000001", event_id="Ev" + channel,
        )) if channel else await runtime.database.bot_execution.submit(actor, bot_slack.bot_id, NewMessage(
            prompt="What do you remember?", request_key="web-memory",
        ))
        assert (await runtime.database.claim_next()).id == follow.id
        prepared = await runtime.admission.prepare(follow.id)
        other = BotMemoryStore(runtime.database, runtime.stores.memory, prepared.scope)
        note = await other.read(other.prefix + "MEMORY.md", max_chars=200)
        if not legacy or channel == "DIRECT01":
            assert note.content == "Release review is Friday."
        else:
            assert note is None
            with pytest.raises(PermissionError):
                await other.read(memory.prefix + "MEMORY.md", max_chars=200)
        await finish(runtime, prepared, "Checked this audience's memory.")
    listing = await BotMemoryLibrary(runtime.database, runtime.stores).listing(actor, bot_slack.bot_id)
    assert listing.paths == ([] if legacy else ["MEMORY.md"])


async def test_removed_shared_sender_cannot_continue_a_subscribed_slack_thread(runtime, actor, bot_slack):
    member = await person(runtime)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == member.id).values(slack_user_id="UMEMBER1"))
    shared = await share(runtime, actor, await runtime.database.bots.read(actor, bot_slack.bot_id), member)
    turn = await send(runtime, bot_slack, message(user="UMEMBER1"))
    await runtime.database.bots.remove_member(actor, bot_slack.bot_id, BotMemberRemove(
        revision=shared.revision, user_id=member.id,
    ))
    with pytest.raises((PermissionError, HTTPException)):
        await authorize(runtime, turn)
    with pytest.raises((PermissionError, HTTPException)):
        await send(runtime, bot_slack, message(
            kind="message", user="UMEMBER1", root="1795900000.000001", stamp="1795900001.000001", event_id="EvREVOKED",
        ))
