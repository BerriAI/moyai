"""Template publication boundaries; actual-model app proof is separate."""

import asyncio
from dataclasses import replace

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from pydantic_ai import Agent, RunContext, RunUsage
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.messages import (
    InstructionPart,
    ModelRequest,
    ModelResponse,
    TextPart,
    ToolCallPart,
    UserPromptPart,
)
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import ToolDefinition
from sqlalchemy import select, update
from test_application_boundaries import sign_in
from test_bot_execution import share
from test_bots import create, person
from test_dispatch_capacity import postgres_database

from moyai.bot_contracts import BotMemberEdit, BotPermissions
from moyai.bot_models import Bot
from moyai.bot_peer_models import BotPeerGrant
from moyai.bot_slack_models import BotSlackApp
from moyai.bot_template_contracts import (
    BotTemplateContent,
    BotTemplateControl,
    BotTemplateEdit,
    BotTemplateLinkCopy,
    BotTemplateLinkCreate,
    BotTemplateRename,
    BotTemplateStart,
)
from moyai.bot_template_models import BotTemplate, BotTemplateChange
from moyai.bot_template_tools import BotTemplateTools
from moyai.contracts import RunScope
from moyai.models import Turn, User

__all__ = ["postgres_database"]

CONTENT = BotTemplateContent(
    name="Release reviewer", description="Review a repository's release.",
    instructions="Ask which repository to review. Check its release notes. Ask before publishing.",
)


async def drafting(runtime, actor, key="draft"):
    bot = (await create(runtime, actor, key)).bot
    body = BotTemplateStart(revision=bot.revision, request_key=key)
    template = await runtime.database.bot_templates.start(actor, bot.id, body)
    turn = await runtime.database.claim_next()
    assert turn is not None
    prepared = await runtime.admission.prepare(turn.id)
    return bot, template, prepared.scope


async def ready(runtime, actor, key="draft"):
    bot, template, scope = await drafting(runtime, actor, key)
    await runtime.database.bot_templates.save_generated(scope, scope.root_run_id, CONTENT)
    return bot, await runtime.database.bot_templates.read(actor, template.id), scope


async def listed(runtime, actor, **kwargs):
    return await runtime.database.bot_templates.listing(actor, view="all", before=None, limit=50, **kwargs)


async def test_draft_is_atomic_private_encrypted_and_not_published_by_model(runtime, actor):
    service = runtime.database.bot_templates
    bot, template, scope = await drafting(runtime, actor)
    assert template.content is None and template.draft_status == "drafting"
    retry = await service.start(actor, bot.id, BotTemplateStart(revision=1, request_key="draft"))
    assert retry.id == template.id
    saved = await service.save_generated(scope, scope.root_run_id, CONTENT)
    assert (await service.save_generated(scope, scope.root_run_id, CONTENT)) == saved
    with pytest.raises(HTTPException, match="already produced"):
        await service.save_generated(scope, scope.root_run_id, CONTENT.model_copy(update={"name": "Changed"}))
    other = await person(runtime, "other-admin", role="admin")
    assert (await listed(runtime, other)).items == []
    with pytest.raises(HTTPException) as hidden:
        await service.read(other, template.id)
    assert hidden.value.status_code == 404
    view = await service.read(actor, template.id)
    assert view.visibility == "private" and view.content == CONTENT and view.can_publish
    async with runtime.database.sessions() as db:
        row = await db.get(BotTemplate, template.id)
        assert CONTENT.instructions not in row.content
        assert row.turn_id == scope.turn_id
        changes = list(await db.scalars(select(BotTemplateChange)))
        assert [change.action for change in changes] == ["draft_requested", "drafted"]
        assert all(CONTENT.instructions not in change.detail for change in changes)


async def test_concurrent_draft_requests_admit_one_turn(runtime, actor):
    bot = (await create(runtime, actor)).bot
    results = await asyncio.gather(*(
        runtime.database.bot_templates.start(actor, bot.id, BotTemplateStart(revision=1, request_key="same"))
        for _ in range(3)
    ))
    assert len({result.id for result in results}) == 1
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(Turn)))) == 1
    with pytest.raises(HTTPException) as conflict:
        await runtime.database.bot_templates.start(actor, bot.id, BotTemplateStart(revision=2, request_key="same"))
    assert conflict.value.status_code == 409


@pytest.mark.parametrize("audience", ["member", "peer", "slack"])
async def test_drafting_and_publication_require_creator_private_bot(runtime, actor, audience):
    service = runtime.database.bot_templates
    bot, template, _ = await ready(runtime, actor)
    other = await person(runtime)
    if audience == "member":
        await share(runtime, actor, bot, other)
    elif audience == "peer":
        source = (await create(runtime, other, "source")).bot
        async with runtime.database.sessions.begin() as db:
            db.add(BotPeerGrant(source_bot_id=source.id, target_bot_id=bot.id, granted_by=actor.id))
    else:
        async with runtime.database.sessions.begin() as db:
            db.add(BotSlackApp(
                bot_id=bot.id, app_id="A_TEST", client_id="synthetic", credentials=runtime.security.seal({}),
                installation=runtime.security.seal({"synthetic": True}),
            ))
    current = await runtime.database.bots.read(actor, bot.id)
    for operation in (
        service.start(actor, bot.id, BotTemplateStart(revision=current.revision, request_key="shared")),
        service.control(actor, template.id, BotTemplateControl(
            revision=template.revision, action="share", acknowledge_content=True,
        )),
        service.public_link(actor, template.id, BotTemplateLinkCreate(
            revision=template.revision, acknowledge_public=True,
        )),
    ):
        with pytest.raises(HTTPException, match="shared access"):
            await operation
    view = await service.read(actor, template.id)
    assert not view.can_publish and view.publication_blocked


async def test_configure_permission_is_not_template_publication_authority(runtime, actor):
    bot = (await create(runtime, actor)).bot
    other = await person(runtime)
    await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
        revision=1, username=other.username,
        permissions=BotPermissions(can_use=True, can_configure=True), acknowledge_history=True,
    ))
    with pytest.raises(HTTPException, match="creator"):
        await runtime.database.bot_templates.start(other, bot.id, BotTemplateStart(revision=2, request_key="draft"))


async def test_human_review_organization_roles_and_stale_revisions(runtime, actor):
    service = runtime.database.bot_templates
    bot, template, scope = await ready(runtime, actor)
    member = await person(runtime)
    admin = await person(runtime, "admin-two", role="admin")
    with pytest.raises(HTTPException, match="Review the complete"):
        await service.control(actor, template.id, BotTemplateControl(revision=2, action="share"))
    edited = await service.edit(actor, template.id, BotTemplateEdit(
        **CONTENT.model_dump(), revision=2,
    ).model_copy(update={"instructions": "The human-reviewed instructions."}))
    # A replayed tool cannot overwrite the author's edit.
    await service.save_generated(scope, scope.root_run_id, CONTENT)
    assert (await service.read(actor, template.id)).content == edited.content
    with pytest.raises(HTTPException, match="changed"):
        await service.control(actor, template.id, BotTemplateControl(
            revision=2, action="share", acknowledge_content=True,
        ))
    shared = await service.control(actor, template.id, BotTemplateControl(
        revision=edited.revision, action="share", acknowledge_content=True,
    ))
    for viewer in (member, admin):
        view = await service.read(viewer, template.id)
        assert view.content == edited.content and view.source_bot_id is None
        assert not view.can_edit and not view.can_publish
        assert view.can_rename == (viewer.id == admin.id)
        with pytest.raises(HTTPException):
            await runtime.database.bots.read(viewer, bot.id)
    with pytest.raises(HTTPException, match="Only the author"):
        await service.edit(admin, template.id, BotTemplateEdit(**CONTENT.model_dump(), revision=shared.revision))
    with pytest.raises(HTTPException):
        await service.rename(member, template.id, BotTemplateRename(revision=shared.revision, name="Denied"))
    renamed = await service.rename(admin, template.id, BotTemplateRename(revision=shared.revision, name="Team release"))
    assert renamed.content.name == "Team release"
    with pytest.raises(HTTPException):
        await service.control(admin, template.id, BotTemplateControl(revision=renamed.revision, action="unshare"))
    deleted = await service.control(admin, template.id, BotTemplateControl(revision=renamed.revision, action="delete"))
    assert deleted.visibility == "deleted"
    assert (await listed(runtime, actor)).items == []
    with pytest.raises(PermissionError, match="removed"):
        await service.save_generated(scope, scope.root_run_id, CONTENT)


async def test_signed_snapshot_is_immutable_verifiable_and_copies_only_creation_fields(runtime, actor):
    service = runtime.database.bot_templates
    bot, template, _ = await ready(runtime, actor)
    with pytest.raises(HTTPException, match="permanent"):
        await service.public_link(actor, template.id, BotTemplateLinkCreate(revision=2))
    link = await service.public_link(actor, template.id, BotTemplateLinkCreate(revision=2, acknowledge_public=True))
    before = service.preview_link(link.token)
    assert before.content == CONTENT
    await service.edit(actor, template.id, BotTemplateEdit(**CONTENT.model_dump(), revision=3).model_copy(
        update={"instructions": "Edited after the public snapshot."},
    ))
    await service.control(actor, template.id, BotTemplateControl(revision=4, action="delete"))
    assert service.preview_link(link.token) == before
    other = await person(runtime)
    body = BotTemplateLinkCopy(token=link.token, request_key="copy", **before.content.model_dump())
    copy = await service.copy_link(other, body)
    assert (await service.copy_link(other, body)).bot.id == copy.bot.id
    assert copy.bot.owner_id == other.id and not copy.bot.shared and copy.bot.id != bot.id
    assert copy.instructions == CONTENT.instructions
    assert (await runtime.database.bot_resources.list(other, copy.bot.id)).items == []
    async with runtime.database.sessions() as db:
        source = await db.get(Bot, bot.id)
        assert runtime.security.unseal(source.instructions).decode() == "Ask before publishing."
    with pytest.raises(HTTPException):
        await runtime.database.bots.read(other, bot.id)
    for bad in (link.token.replace("Release reviewer", "Hacked reviewer"), link.token + "x", "", "x" * 100001):
        with pytest.raises(HTTPException, match="invalid"):
            service.preview_link(bad)
    with pytest.raises(ValidationError):
        BotTemplateLinkCopy(**body.model_dump(), connection_ids=["forbidden"])
    with pytest.raises(HTTPException, match="invalid"):
        await service.copy_link(other, body.model_copy(update={"token": link.token + "x", "request_key": "denied"}))


@pytest.mark.parametrize("change", ["stopped", "revoked", "deleted", "other_turn", "nested", "ordinary"])
async def test_draft_tool_rechecks_bound_turn_and_live_authority(runtime, actor, change):
    service = runtime.database.bot_templates
    bot, template, scope = await drafting(runtime, actor)
    run_id = scope.root_run_id
    async with runtime.database.sessions.begin() as db:
        if change == "stopped":
            (await db.get(Turn, scope.turn_id)).status = "stopped"
        elif change == "revoked":
            (await db.get(Bot, bot.id)).authority_revision += 1
        elif change == "deleted":
            (await db.get(BotTemplate, template.id)).visibility = "deleted"
        elif change == "other_turn":
            scope = replace(scope, turn_id="another-turn")
        elif change == "nested":
            run_id = "nested"
        else:
            scope = replace(scope, bot=None)
    with pytest.raises((PermissionError, HTTPException)):
        await service.save_generated(scope, run_id, CONTENT)
    async with runtime.database.sessions() as db:
        assert (await db.get(BotTemplate, template.id)).content is None
    if change == "deleted":
        # Deleting the draft must not turn its running model into an ordinary
        # unrestricted bot turn.
        with pytest.raises(PermissionError):
            await service.draft_instructions(scope, run_id)


async def test_restricted_native_model_request_excludes_history_memory_and_other_tools(runtime, actor):
    _, template, scope = await drafting(runtime, actor)
    calls = 0

    class PrivateContext(AbstractCapability[RunScope]):
        async def before_model_request(self, ctx, request_context):
            return replace(request_context, messages=[
                ModelRequest(parts=[UserPromptPart("PRIVATE_MEMORY_INJECTION")]), *request_context.messages,
            ], model_request_parameters=replace(
                request_context.model_request_parameters,
                instruction_parts=[InstructionPart("PRIVATE_ACCOUNT_INSTRUCTION")],
            ))

    def model(messages, info):
        nonlocal calls
        calls += 1
        serialized = repr(messages) + repr(info.instructions)
        for private in ("PRIVATE_HISTORY", "PRIVATE_MEMORY_INJECTION", "PRIVATE_ACCOUNT_INSTRUCTION"):
            assert private not in serialized
        assert "Ask before publishing." in serialized
        assert [tool.name for tool in info.function_tools] == ["bot_template_draft"]
        if calls == 1:
            return ModelResponse(parts=[ToolCallPart("bot_template_draft", {"content": CONTENT.model_dump()}, "draft")])
        assert "Private draft saved" in serialized
        return ModelResponse(parts=[TextPart("Draft ready for your review.")])

    agent = Agent(FunctionModel(model), deps_type=RunScope, capabilities=[
        PrivateContext(), BotTemplateTools(runtime.database),
    ])

    @agent.tool_plain
    def forbidden_external_write():
        raise AssertionError("A draft cannot execute external tools.")

    await agent.run(
        "Draft the template.", deps=scope, run_id=scope.root_run_id,
        message_history=[ModelRequest(parts=[UserPromptPart("PRIVATE_HISTORY")], run_id="old")],
    )
    assert calls == 2
    assert (await runtime.database.bot_templates.read(actor, template.id)).content == CONTENT
    controls = BotTemplateTools(runtime.database)
    ordinary = replace(scope, bot=None)
    ctx = RunContext(deps=ordinary, model=TestModel(), usage=RunUsage(), run_id=scope.root_run_id)
    definitions = [ToolDefinition(name="bot_template_draft"), ToolDefinition(name="normal")]
    assert [tool.name for tool in await controls.prepare_tools(ctx, definitions)] == ["normal"]


async def test_http_preview_has_no_creation_and_copy_reverifies_signature(runtime, actor):
    _, template, _ = await ready(runtime, actor)
    link = await runtime.database.bot_templates.public_link(actor, template.id, BotTemplateLinkCreate(
        revision=2, acknowledge_public=True,
    ))
    async with sign_in(runtime) as client:
        response = await client.post("/api/public/bot-template-preview", json={"token": link.token})
        assert response.status_code == 200 and response.json()["content"] == CONTENT.model_dump()
        assert response.headers["Cache-Control"] == "no-store"
        response = await client.post("/api/bot-templates/copy-public", json={
            **CONTENT.model_dump(), "request_key": "copy", "token": link.token + "tampered",
        })
        assert response.status_code == 422
    assert len(await runtime.database.bots.list(actor)) == 1


async def test_organization_withdrawal_hides_template_but_keeps_existing_public_snapshot(runtime, actor):
    _, template, _ = await ready(runtime, actor)
    service = runtime.database.bot_templates
    other = await person(runtime)
    shared = await service.control(actor, template.id, BotTemplateControl(revision=2, action="share", acknowledge_content=True))
    link = await service.public_link(actor, template.id, BotTemplateLinkCreate(
        revision=shared.revision, acknowledge_public=True,
    ))
    assert len((await listed(runtime, other)).items) == 1
    await service.control(actor, template.id, BotTemplateControl(revision=shared.revision + 1, action="unshare"))
    assert (await listed(runtime, other)).items == []
    assert service.preview_link(link.token).content == CONTENT


async def test_disabled_creator_cannot_publish_or_save(runtime, actor):
    _, template, scope = await ready(runtime, actor)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == actor.id).values(enabled=False))
    with pytest.raises(HTTPException):
        await runtime.database.bot_templates.public_link(actor, template.id, BotTemplateLinkCreate(
            revision=2, acknowledge_public=True,
        ))
    with pytest.raises(PermissionError):
        await runtime.database.bot_templates.save_generated(scope, scope.root_run_id, CONTENT)


async def test_publication_records_review_evidence_and_rejects_oversized_encoded_content(runtime, actor):
    _, template, _ = await ready(runtime, actor)
    service = runtime.database.bot_templates
    link = await service.public_link(actor, template.id, BotTemplateLinkCreate(revision=2, acknowledge_public=True))
    async with runtime.database.sessions() as db:
        receipt = await db.get(BotTemplateChange, (template.id, 3))
        assert receipt.action == "public_link" and receipt.actor_id == actor.id
        assert link.token not in receipt.detail
        assert service.preview_link(link.token).model_dump_json().encode() == runtime.security.unseal(receipt.detail)
    edited = await service.edit(actor, template.id, BotTemplateEdit(
        **CONTENT.model_dump(), revision=3,
    ).model_copy(update={"instructions": "\x00" * 32000}))
    with pytest.raises(HTTPException, match="too large"):
        await service.public_link(actor, template.id, BotTemplateLinkCreate(revision=edited.revision, acknowledge_public=True))
    assert (await service.read(actor, template.id)).revision == edited.revision


async def test_valid_signature_still_requires_a_valid_typed_snapshot(runtime):
    for value in ([], {"version": 2}, {"version": 1, "content": {}}):
        token = runtime.security.template_links.dumps(value)
        with pytest.raises(HTTPException, match="invalid"):
            runtime.database.bot_templates.preview_link(token)
