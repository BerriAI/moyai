"""SDK metadata and shared real byte/inspection pipeline; synthetic Slack HTTP."""

import json
from io import BytesIO

import aiohttp
import pytest
import pytest_asyncio
from fastapi import HTTPException
from PIL import Image
from sqlalchemy import select, update
from test_bot_slack_inputs import bot_slack, intake, message, slack_sdk

from moyai.bot_slack_files import BotSlackFiles
from moyai.bot_slack_inputs import BotSlackEnvelope
from moyai.bot_slack_models import BotSlackApp
from moyai.models import SlackInbox, Upload, User

__all__ = ["bot_slack", "slack_sdk"]


@pytest_asyncio.fixture
async def file_http(slack_sdk, monkeypatch):
    original = aiohttp.ClientSession._request

    async def request(self, method, url, **kwargs):
        if str(url).startswith("https://files.slack.com/"):
            assert method == "GET" and kwargs["allow_redirects"] is False
            assert kwargs["headers"]["Accept-Encoding"] == "identity"
            return await original(self, method, slack_sdk.download_url, **kwargs)
        return await original(self, method, url, **kwargs)
    monkeypatch.setattr(aiohttp.ClientSession, "_request", request)
    return slack_sdk


async def file_input(runtime, bot, **changes):
    return await intake(runtime.database, bot.bot_id, message(files=[{"id": "FLOCAL01"}], **changes))


async def capture(runtime, key):
    async with runtime.database.sessions() as db:
        return runtime.database.bot_slack_inputs.envelope(await db.get(SlackInbox, key)).attachments


async def test_files_use_bot_sdk_and_shared_pipeline_then_bind_to_only_source_thread(runtime, actor, bot_slack, file_http):
    key = await file_input(runtime, bot_slack)
    files = BotSlackFiles(runtime)
    await files.prepare(key)
    first = await capture(runtime, key)
    assert first.actor_id == actor.id and len(first.uploads) == 1 and not first.images
    assert "Verified local release notes." in first.context and "untrusted reference data" in first.context
    await files.prepare(key)
    assert file_http.downloads == 1
    turn = await runtime.database.bot_slack_inputs.admit(key)
    assert (await runtime.database.claim_next()).id == turn.id
    prepared = await runtime.admission.prepare(turn.id)
    await runtime.database.authorize_scope(prepared.scope)
    async with runtime.database.sessions() as db:
        upload = await db.get(Upload, first.uploads[0])
        assert upload.owner_id == actor.id and upload.session_id == turn.session_id
        assert await runtime.objects.get(upload.digest) == file_http.file_bytes
    assert "Verified local release notes." in runtime.security.unseal(turn.prompt).decode()
    assert any(method == "files.info" for method, _ in file_http.calls)
    # The retained attachment cannot create browser access to the Slack audience.
    with pytest.raises(HTTPException):
        await runtime.database.session(actor, turn.session_id)


async def test_duplicate_message_and_mention_share_one_attachment_and_turn(runtime, bot_slack, file_http):
    first = await file_input(runtime, bot_slack)
    second = await file_input(runtime, bot_slack, kind="message", event_id="EvSECOND")
    service = BotSlackFiles(runtime)
    await service.prepare(first)
    a = await runtime.database.bot_slack_inputs.admit(first)
    await service.prepare(second)
    b = await runtime.database.bot_slack_inputs.admit(second)
    assert a.id == b.id and file_http.downloads == 1
    async with runtime.database.sessions() as db:
        # Original and cached inspection, not a copy per webhook envelope.
        assert len(list(await db.scalars(select(Upload)))) == 2


async def test_image_preview_enters_existing_native_model_input_path(runtime, bot_slack, file_http):
    raw = BytesIO()
    Image.new("RGB", (24, 24), "navy").save(raw, "PNG")
    file_http.file_bytes = raw.getvalue()
    file_http.file_overrides = {"name": "diagram.png", "mimetype": "image/png"}
    key = await file_input(runtime, bot_slack)
    await BotSlackFiles(runtime).prepare(key)
    saved = await capture(runtime, key)
    assert len(saved.images) == 1 and len(saved.uploads) == 2
    turn = await runtime.database.bot_slack_inputs.admit(key)
    assert (await runtime.database.claim_next()).id == turn.id
    prepared = await runtime.admission.prepare(turn.id)
    images = await runtime.database.input_images(turn.id, session_id=turn.session_id)
    assert len(images) == 1 and images[0].media_type == "image/jpeg"
    await runtime.database.authorize_scope(prepared.scope)


@pytest.mark.parametrize("case", ["missing_scope", "external_url", "external_file"])
async def test_unavailable_attachments_are_explicit_and_do_not_discard_authored_text(runtime, bot_slack, file_http, case):
    if case == "missing_scope":
        file_http.file_error = case
    else:
        file_http.file_overrides = (
            {"url_private_download": "https://other.invalid/private"} if case == "external_url"
            else {"is_external": True}
        )
    key = await file_input(runtime, bot_slack)
    await BotSlackFiles(runtime).prepare(key)
    saved = await capture(runtime, key)
    assert not saved.uploads and saved.files[0]["error"]["phase"] == "slack_attachment_read"
    turn = await runtime.database.bot_slack_inputs.admit(key)
    prompt = runtime.security.unseal(turn.prompt).decode()
    assert "Help with this release." in prompt and "Preview/transcription failures are not proof" in prompt
    assert file_http.downloads == 0


@pytest.mark.parametrize("change", ["sender", "installation", "message"])
async def test_attachment_capture_cannot_be_transferred_to_changed_authority(runtime, actor, bot_slack, file_http, change):
    key = await file_input(runtime, bot_slack)
    await BotSlackFiles(runtime).prepare(key)
    async with runtime.database.sessions.begin() as db:
        if change == "sender":
            await db.execute(update(User).where(User.id == actor.id).values(auth_version=User.auth_version + 1))
        elif change == "installation":
            await db.execute(update(BotSlackApp).where(
                BotSlackApp.bot_id == bot_slack.bot_id,
            ).values(generation=BotSlackApp.generation + 1))
        else:
            inbox = await db.get(SlackInbox, key)
            value = BotSlackEnvelope.model_validate_json(runtime.security.unseal(inbox.payload))
            value.attachments.message_key = "different-source"
            inbox.payload = runtime.security.seal(value.model_dump_json())
    with pytest.raises((HTTPException, PermissionError)):
        await runtime.database.bot_slack_inputs.admit(key)
    async with runtime.database.sessions() as db:
        assert all(item.session_id is None for item in await db.scalars(select(Upload)))


async def test_slack_file_prepare_does_not_read_for_unlinked_sender(runtime, bot_slack, file_http):
    key = await file_input(runtime, bot_slack, user="UUNKNOWN")
    with pytest.raises(HTTPException):
        await BotSlackFiles(runtime).prepare(key)
    assert not [method for method, _ in file_http.calls if method == "files.info"]


async def test_prepared_source_fingerprint_detects_changed_file_context(runtime, bot_slack, file_http):
    key = await file_input(runtime, bot_slack)
    await BotSlackFiles(runtime).prepare(key)
    turn = await runtime.database.bot_slack_inputs.admit(key)
    async with runtime.database.sessions.begin() as db:
        inbox = await db.get(SlackInbox, key)
        value = json.loads(runtime.security.unseal(inbox.payload))
        value["attachments"]["context"] = "Different file content."
        inbox.payload = runtime.security.seal(value)
    with pytest.raises(PermissionError):
        async with runtime.database.sessions() as db:
            await runtime.database.bot_execution.authorize(db, turn)
