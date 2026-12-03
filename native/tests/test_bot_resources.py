"""Bot access is attributable, bounded, and live-revocable across senders."""

import json

import pytest
import test_product_connections as product_connections
from fastapi import HTTPException
from sqlalchemy import select, update
from test_bots import create, person

from moyai.bot_contracts import (
    BotConnectionAdd,
    BotConnectionRevoke,
    BotControl,
    BotMemberEdit,
    BotMemberRemove,
    BotPermissions,
)
from moyai.bot_execution_models import BotRuntimeState
from moyai.bot_models import Bot, BotChange, BotMembership, BotSharedCoordinator, BotSharedMemory
from moyai.bot_resource_models import BotConnectionGrant
from moyai.bot_resources import BotConnectionAuthority
from moyai.models import Connection, User

bridge = product_connections.bridge
mixed_connections = product_connections.mixed_connections


async def connection(runtime, owner, *, read_only=False, require_approval=False):
    async with runtime.database.sessions.begin() as db:
        row = Connection(
            owner_id=owner.id, kind="github", name="Release repository",
            credential=runtime.security.seal("synthetic-resource-test-secret"),
            read_only=read_only,
            policy=json.dumps({"require_approval": require_approval, "allowed_tools": ["get_issue", "create_issue"]}),
        )
        db.add(row)
        await db.flush()
        return row


def access(row, revision=1, **changes):
    return BotConnectionAdd(
        revision=revision, connection_id=row.id, connection_revision=row.revision,
        acknowledge_access=True, **changes,
    )


async def resolved(runtime, bot_id, grant):
    async with runtime.database.sessions.begin() as db:
        return await runtime.database.bot_resources.resolve(
            db, bot_id, [BotConnectionAuthority(grant.id, grant.revision)],
        )


async def test_grants_keep_giver_identity_and_narrow_existing_policy_without_copying_secrets(runtime, actor):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    grant = await runtime.database.bot_resources.add(actor, bot.id, access(source, allowed_tools=["get_issue"]))
    other = await person(runtime)
    await connection(runtime, other)
    await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
        revision=2, username=other.username, permissions=BotPermissions(can_use=True), acknowledge_history=True,
    ))
    view = await runtime.database.bot_resources.list(other, bot.id)
    assert view.items == [] and not view.can_add
    result = (await resolved(runtime, bot.id, grant))[0]
    assert result.giver_id == actor.id
    assert result.grant.id == source.id and result.grant.read_only
    assert result.grant.policy["allowed_tools"] == ["get_issue"]
    assert result.grant.policy["require_approval"]
    assert "credential" not in grant.model_dump_json() and "secret" not in grant.model_dump_json()
    async with runtime.database.sessions() as db:
        row = await db.get(BotConnectionGrant, grant.id)
        stored = {column.name: getattr(row, column.name) for column in row.__table__.columns}
        assert source.credential not in json.dumps(stored)
        assert "synthetic-resource-test-secret" not in json.dumps(stored)


async def test_slack_bot_grants_are_read_only_without_changing_the_givers_account(runtime, actor):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(Connection).where(Connection.id == source.id).values(
            kind="slack", policy=json.dumps({"require_approval": False, "allowed_tools": ["search", "send"]}),
        ))
    with pytest.raises(HTTPException) as denied:
        await runtime.database.bot_resources.add(actor, bot.id, access(source, read_only=False))
    assert denied.value.status_code == 422 and "bot's own Slack app" in denied.value.detail
    grant = await runtime.database.bot_resources.add(actor, bot.id, access(source))
    assert grant.read_only
    # Historical grants may predate the product boundary. Resolve and expose
    # effective restrictions without broadening or mutating the source account.
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(BotConnectionGrant).where(BotConnectionGrant.id == grant.id).values(read_only=False))
    assert (await resolved(runtime, bot.id, grant))[0].grant.read_only
    assert (await runtime.database.bot_resources.list(actor, bot.id)).items[0].read_only
    async with runtime.database.sessions() as db:
        personal = await runtime.database.resolve_grants(db, actor.id, [source.id])
    assert personal[0].kind == "slack" and not personal[0].read_only


async def test_giver_can_revoke_after_losing_bot_access_but_cannot_read_bot(runtime, actor):
    bot = (await create(runtime, actor)).bot
    giver = await person(runtime, "giver")
    await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
        revision=1, username=giver.username, permissions=BotPermissions(can_configure=True),
    ))
    source = await connection(runtime, giver)
    grant = await runtime.database.bot_resources.add(giver, bot.id, access(source, revision=2))
    await runtime.database.bots.remove_member(actor, bot.id, BotMemberRemove(revision=3, user_id=giver.id))
    with pytest.raises(HTTPException) as hidden:
        await runtime.database.bot_resources.list(giver, bot.id)
    assert hidden.value.status_code == 404
    given = await runtime.database.bot_resources.given(giver)
    assert [row.id for row in given] == [grant.id]
    assert given[0].bot_name == bot.name
    await runtime.database.bot_resources.revoke(giver, bot.id, grant.id, BotConnectionRevoke(revision=1))
    assert await runtime.database.bot_resources.given(giver) == []
    with pytest.raises(PermissionError, match="revoked"):
        await resolved(runtime, bot.id, grant)


@pytest.mark.parametrize("permission", ["use", "configure", "share"])
async def test_resource_add_and_revoke_permissions_are_independent(runtime, actor, permission):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    grant = await runtime.database.bot_resources.add(actor, bot.id, access(source))
    member = await person(runtime)
    await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
        revision=2, username=member.username,
        permissions=BotPermissions.model_validate({f"can_{permission}": True}), acknowledge_history=True,
    ))
    personal = await connection(runtime, member)
    if permission == "configure":
        await runtime.database.bot_resources.add(member, bot.id, access(personal, revision=3))
    else:
        with pytest.raises(HTTPException) as denied:
            await runtime.database.bot_resources.add(member, bot.id, access(personal, revision=3))
        assert denied.value.status_code == 403
    view = await runtime.database.bot_resources.list(member, bot.id)
    assert (grant.id in {item.id for item in view.items}) == (permission in {"share", "configure"})
    if permission in {"share", "configure"}:
        await runtime.database.bot_resources.revoke(member, bot.id, grant.id, BotConnectionRevoke(revision=1))
    else:
        with pytest.raises(HTTPException) as denied:
            await runtime.database.bot_resources.revoke(member, bot.id, grant.id, BotConnectionRevoke(revision=1))
        assert denied.value.status_code == 404


async def test_unauthorized_sources_broadening_and_missing_ack_do_not_create_a_grant(runtime, actor):
    bot = (await create(runtime, actor)).bot
    outsider = await person(runtime)
    private = await connection(runtime, outsider)
    source = await connection(runtime, actor, read_only=True, require_approval=True)
    for body in (
        access(private),
        access(source, read_only=False),
        access(source, require_approval=False),
        access(source, allowed_tools=["delete_repository"]),
        access(source).model_copy(update={"acknowledge_access": False}),
        access(source).model_copy(update={"connection_id": "github"}),
        access(source).model_copy(update={"connection_revision": source.revision + 1}),
    ):
        with pytest.raises(HTTPException):
            await runtime.database.bot_resources.add(actor, bot.id, body)
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotConnectionGrant)))
        assert (await db.get(Bot, bot.id)).revision == 1


@pytest.mark.parametrize("change", ["disabled", "revision", "credential", "giver"])
async def test_current_authority_changes_fence_captured_grants(runtime, actor, change):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    grant = await runtime.database.bot_resources.add(actor, bot.id, access(source))
    async with runtime.database.sessions.begin() as db:
        if change == "giver":
            await db.execute(update(User).where(User.id == actor.id).values(auth_version=User.auth_version + 1))
        else:
            values = {
                "disabled": {"enabled": False}, "revision": {"revision": 2},
                "credential": {"credential": runtime.security.seal("replacement-secret")},
            }[change]
            await db.execute(update(Connection).where(Connection.id == source.id).values(**values))
    with pytest.raises((HTTPException, PermissionError)):
        await resolved(runtime, bot.id, grant)


async def test_revocation_regrant_and_pause_never_revive_old_receipts(runtime, actor):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    resources = runtime.database.bot_resources
    grant = await resources.add(actor, bot.id, access(source))
    with pytest.raises(HTTPException):
        await resources.add(actor, bot.id, access(source, revision=2))
    await resources.revoke(actor, bot.id, grant.id, BotConnectionRevoke(revision=1))
    renewed = await resources.add(actor, bot.id, access(source, revision=3))
    assert renewed.id == grant.id and renewed.revision == 3
    with pytest.raises(PermissionError):
        await resolved(runtime, bot.id, grant)
    assert len(await resolved(runtime, bot.id, renewed)) == 1
    await runtime.database.bots.control(actor, bot.id, BotControl(revision=4, action="pause"))
    with pytest.raises(PermissionError, match="not active"):
        await resolved(runtime, bot.id, renewed)
    other = (await create(runtime, actor, "other")).bot
    with pytest.raises(PermissionError):
        await resolved(runtime, other.id, renewed)


async def test_new_input_captures_remaining_valid_accounts_but_does_not_hide_outages(runtime, actor, monkeypatch):
    bot = (await create(runtime, actor)).bot
    first, second = await connection(runtime, actor), await connection(runtime, actor)
    valid = await runtime.database.bot_resources.add(actor, bot.id, access(first))
    unavailable = await runtime.database.bot_resources.add(actor, bot.id, access(second, revision=2))
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(Connection).where(Connection.id == second.id).values(enabled=False))
    async with runtime.database.sessions.begin() as db:
        assert await runtime.database.bot_resources.capture(db, bot.id) == [BotConnectionAuthority(valid.id, valid.revision)]
    with pytest.raises(HTTPException):
        await resolved(runtime, bot.id, unavailable)

    async def outage(_db, _row):
        raise HTTPException(503, "Account authority is unavailable.")

    monkeypatch.setattr(runtime.database.bot_resources, "_source", outage)
    async with runtime.database.sessions.begin() as db:
        with pytest.raises(HTTPException) as failure:
            await runtime.database.bot_resources.capture(db, bot.id)
        assert failure.value.status_code == 503


async def test_stale_grant_writes_cannot_replace_current_resources(runtime, actor):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    resources = runtime.database.bot_resources
    grant = await resources.add(actor, bot.id, access(source))
    another = await connection(runtime, actor)
    with pytest.raises(HTTPException) as stale:
        await resources.add(actor, bot.id, access(another))
    assert stale.value.status_code == 409
    with pytest.raises(HTTPException) as stale:
        await resources.revoke(actor, bot.id, grant.id, BotConnectionRevoke(revision=2))
    assert stale.value.status_code == 409
    assert len(await resolved(runtime, bot.id, grant)) == 1


async def test_reused_transaction_does_not_trust_a_cached_connection(runtime, actor):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    resources = runtime.database.bot_resources
    grant = await resources.add(actor, bot.id, access(source))
    async with runtime.database.sessions.begin() as db:
        cached = await db.get(Connection, source.id)
        references = [BotConnectionAuthority(grant.id, grant.revision)]
        await resources.resolve(db, bot.id, references)
        # Simulate another writer using SQL, without synchronizing this identity map.
        await db.execute(update(Connection).where(Connection.id == source.id).values(
            enabled=False,
        ).execution_options(synchronize_session=False))
        assert cached.enabled
        with pytest.raises(HTTPException):
            await resources.resolve(db, bot.id, references)


async def test_canonical_grants_reject_provider_aliases_and_track_upstream_revocation(
    mixed_connections, runtime, monkeypatch,
):
    service = mixed_connections
    monkeypatch.setattr(runtime.database, "sessions", service.database.sessions)
    monkeypatch.setattr(runtime.database, "product_connections", service)
    async with service.database.sessions.begin() as db:
        connection = await db.connection()
        await connection.run_sync(lambda sync: Bot.metadata.create_all(
            sync, tables=[
                Bot.__table__, BotMembership.__table__, BotChange.__table__,
                BotConnectionGrant.__table__, BotRuntimeState.__table__,
                BotSharedMemory.__table__,
                BotSharedCoordinator.__table__,
            ],
        ))
        owner = await db.get(User, "google:owner")
    bot = (await create(runtime, owner)).bot
    async with service.database.sessions.begin() as db:
        canonical = (await service.resolve_grants(owner.id, ["linear"], db=db))[0]
    body = BotConnectionAdd(
        revision=1, connection_id="linear", connection_revision=canonical.revision, acknowledge_access=True,
    )
    with pytest.raises(HTTPException) as refused:
        await runtime.database.bot_resources.add(owner, bot.id, body)
    assert refused.value.status_code == 422
    grant = await runtime.database.bot_resources.add(
        owner, bot.id, body.model_copy(update={"connection_id": canonical.id}),
    )
    assert (await resolved(runtime, bot.id, grant))[0].grant.credential == ""
    service.store.execute(
        "INSERT INTO connection_policies(provider,enabled,read_only) VALUES('linear',0,0) "
        "ON CONFLICT(provider) DO UPDATE SET enabled=0",
    )
    with pytest.raises(HTTPException):
        await resolved(runtime, bot.id, grant)
    assert (await runtime.database.bot_resources.list(owner, bot.id)).items[0].status == "unavailable"
