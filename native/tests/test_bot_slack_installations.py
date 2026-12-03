"""Supplementary OAuth contract checks using the actual SDK against local HTTP.

These controlled Slack responses do not establish live workspace installation.
"""

import asyncio
import json
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest
import pytest_asyncio
from aiohttp import web
from fastapi import HTTPException
from pydantic import SecretStr
from slack_sdk.web.async_client import AsyncWebClient
from test_application_boundaries import sign_in
from test_bots import create, person

from moyai.bot_contracts import BotMemberEdit, BotPermissions
from moyai.bot_slack_contracts import BotSlackAction, BotSlackChannelSelection, BotSlackConfigure
from moyai.bot_slack_installations import CALLBACK, SCOPES
from moyai.bot_slack_models import BotSlackApp


@pytest_asyncio.fixture
async def slack_sdk(runtime, monkeypatch):
    runtime.settings.public_url = "https://moyai.example.test"
    state = SimpleNamespace(
        calls=[], oauth_overrides={}, auth_overrides={}, error=None, error_headers={},
        rotation_entered=asyncio.Event(), rotation_release=asyncio.Event(), hold_rotation=False,
        messages=[], post_mode="confirmed", post_overrides={},
        post_error=None, post_error_status=200,
        post_entered=asyncio.Event(), post_release=asyncio.Event(),
        channel_entered=asyncio.Event(), channel_release=asyncio.Event(), hold_channel=None,
        profile_overrides={}, profile_entered=asyncio.Event(), profile_release=asyncio.Event(), hold_profile=False,
        file_bytes=b"Verified local release notes.\n", file_overrides={}, file_error=None, downloads=0,
        lookup_by_email={"admin@example.test": "UOWNER01"},
        channels={
            "CPUBLIC1": {"id": "CPUBLIC1", "name": "release-test", "is_member": False, "is_private": False},
            "GPRIVATE1": {"id": "GPRIVATE1", "name": "private-test", "is_member": False, "is_private": True},
        },
    )

    async def api(request):
        body = await request.json() if request.content_type == "application/json" else dict(await request.post())
        method = request.match_info["method"]
        body = {**request.query, **body}
        state.calls.append((method, body))
        if state.error:
            return web.json_response({"ok": False, "error": state.error}, headers=state.error_headers)
        if method == "oauth.v2.access":
            if body.get("grant_type") == "refresh_token":
                assert body["refresh_token"] == "synthetic-refresh"
                state.rotation_entered.set()
                if state.hold_rotation:
                    await state.rotation_release.wait()
                return web.json_response({
                    "ok": True, "access_token": "synthetic-rotated", "refresh_token": "synthetic-next",
                    "expires_in": 43200, "token_type": "bot",
                })
            return web.json_response({
                "ok": True, "app_id": "ATEST001", "token_type": "bot", "access_token": "synthetic-access",
                "scope": ",".join(SCOPES), "bot_user_id": "UBOT001",
                "team": {"id": "TLOCAL01", "name": "Local test"}, "authed_user": {"id": "UOWNER01"},
                "refresh_token": "synthetic-refresh", "expires_in": 43200, **state.oauth_overrides,
            })
        if method == "auth.test":
            return web.json_response({
                "ok": True, "team_id": "TLOCAL01", "user_id": "UBOT001", "bot_id": "BBOT001", **state.auth_overrides,
            })
        if method == "users.info":
            state.profile_entered.set()
            if state.hold_profile:
                await state.profile_release.wait()
            return web.json_response({"ok": True, "user": {
                "id": body["user"], "team_id": "TLOCAL01",
                "profile": {"email": "admin@example.test", "real_name": "Verified sender"},
                **state.profile_overrides,
            }})
        if method == "users.lookupByEmail":
            user = state.lookup_by_email.get(body["email"])
            return web.json_response(
                {"ok": True, "user": {"id": user}} if user else {"ok": False, "error": "users_not_found"},
            )
        if method == "files.info":
            if state.file_error:
                return web.json_response({"ok": False, "error": state.file_error})
            return web.json_response({"ok": True, "file": {
                "id": body["file"], "name": "notes.txt", "size": len(state.file_bytes), "mimetype": "text/plain",
                "url_private_download": "https://files.slack.com/files-pri/TLOCAL01-FLOCAL01/notes.txt",
                **state.file_overrides,
            }})
        if method == "download":
            state.downloads += 1
            return web.Response(body=state.file_bytes, content_type="application/octet-stream")
        if method == "conversations.list":
            channels = list(state.channels.values())
            if body.get("types") == "im":
                channels = [channel for channel in channels if channel.get("is_im")]
            return web.json_response({"ok": True, "channels": channels,
                                      "response_metadata": {"next_cursor": ""}})
        if method == "conversations.info":
            if state.hold_channel == "info":
                state.channel_entered.set()
                await state.channel_release.wait()
            return web.json_response({"ok": True, "channel": state.channels[body["channel"]]})
        if method == "conversations.join":
            if state.hold_channel == "join":
                state.channel_entered.set()
                await state.channel_release.wait()
            state.channels[body["channel"]]["is_member"] = True
            return web.json_response({"ok": True, "channel": state.channels[body["channel"]]})
        if method == "chat.postMessage":
            state.post_entered.set()
            if state.post_error:
                return web.json_response({"ok": False, "error": state.post_error}, status=state.post_error_status)
            if state.post_mode == "rate":
                return web.json_response({"ok": False, "error": "ratelimited"}, status=429, headers={"Retry-After": "12"})
            if state.post_mode == "denied":
                return web.json_response({"ok": False, "error": "not_in_channel"})
            if state.post_mode == "hold":
                await state.post_release.wait()
            if body["channel"].startswith(("U", "W")):
                user = body["channel"]
                channel = "D" + user[1:]
                state.channels[channel] = {"id": channel, "user": user, "is_im": True}
                body = {**body, "channel": channel}
            message = {
                **body, "ts": f"1795900001.{len(state.messages) + 1:06d}", "user": "UBOT001", "app_id": "ATEST001",
            }
            state.messages.append(message)
            if state.post_mode == "lost":
                request.transport.close()
            return web.json_response({
                "ok": True, "channel": body["channel"], "ts": message["ts"], "message": message, **state.post_overrides,
            })
        if method == "conversations.replies":
            return web.json_response({"ok": True, "messages": [
                message for message in state.messages
                if message["channel"] == body["channel"] and message.get("thread_ts") == body["ts"]
            ], "response_metadata": {"next_cursor": ""}})
        if method == "conversations.history":
            return web.json_response({"ok": True, "messages": [
                message for message in state.messages if message["channel"] == body["channel"]
            ], "response_metadata": {"next_cursor": ""}})
        raise AssertionError(method)

    app = web.Application()
    app.router.add_route("*", "/api/{method}", api)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = runner.addresses[0][1]
    state.download_url = f"http://127.0.0.1:{port}/api/download"
    monkeypatch.setattr(runtime.database.bot_slack, "client", lambda token=None: AsyncWebClient(
        token=token, base_url=f"http://127.0.0.1:{port}/api/", proxy="", retry_handlers=[], timeout=2,
    ))
    try:
        yield state
    finally:
        await runner.cleanup()


async def configure(runtime, actor, *, key="one", app_id="ATEST001"):
    bot = (await create(runtime, actor, key)).bot
    return await runtime.database.bot_slack.configure(actor, bot.id, BotSlackConfigure(
        revision=bot.revision, app_id=app_id, client_id="123.456",
        client_secret=SecretStr("synthetic-client-secret"), signing_secret=SecretStr("synthetic-signing-secret"),
    ))


async def pending(runtime, actor, bot):
    url = await runtime.database.bot_slack.start(actor, bot.bot_id, BotSlackAction(revision=bot.revision), "browser-one")
    query = parse_qs(urlsplit(url).query)
    assert query["redirect_uri"] == ["https://moyai.example.test" + CALLBACK]
    assert set(query["scope"][0].split(",")) == set(SCOPES)
    assert urlsplit(url).netloc == "slack.com"
    return query["state"][0]


async def installed(runtime, actor):
    bot = await configure(runtime, actor)
    state = await pending(runtime, actor, bot)
    assert await runtime.database.bot_slack.complete(actor, state, "synthetic-code", "", "browser-one") == (
        bot.bot_id, "connected",
    )
    return await runtime.database.bot_slack.view(actor, bot.bot_id)


async def test_app_setup_is_creator_scoped_and_never_returns_secrets(runtime, actor, slack_sdk):
    bot = await configure(runtime, actor)
    text = bot.model_dump_json()
    assert "secret" not in text and "synthetic" not in text and bot.configured and not bot.connected
    setup = await runtime.database.bot_slack.setup(actor, bot.bot_id)
    manifest = json.loads(setup.manifest)
    assert manifest["oauth_config"]["scopes"]["bot"] == list(SCOPES)
    assert setup.events_url.endswith(f"/hooks/bots/{bot.bot_id}/slack")
    assert manifest["settings"]["interactivity"] == {"is_enabled": True, "request_url": setup.events_url}
    assert "event_subscriptions" not in manifest["settings"]  # secret unavailable at app creation
    async with runtime.database.sessions() as db:
        row = await db.get(BotSlackApp, bot.bot_id)
        assert "synthetic" not in row.credentials
    other = await person(runtime)
    await runtime.database.bots.set_member(actor, bot.bot_id, BotMemberEdit(
        revision=bot.revision, username=other.username, permissions=BotPermissions(can_configure=True),
    ))
    assert not (await runtime.database.bot_slack.view(other, bot.bot_id)).can_authorize
    with pytest.raises(HTTPException) as denied:
        await runtime.database.bot_slack.setup(other, bot.bot_id)
    assert denied.value.status_code == 403
    with pytest.raises(HTTPException) as duplicate:
        await configure(runtime, actor, key="two")
    assert duplicate.value.status_code == 409
    second = await configure(runtime, actor, key="two", app_id="ATEST002")
    assert second.bot_id != bot.bot_id and second.app_id != bot.app_id


async def test_oauth_is_one_use_browser_bound_and_checks_installed_identity(runtime, actor, slack_sdk):
    bot = await configure(runtime, actor)
    state = await pending(runtime, actor, bot)
    service = runtime.database.bot_slack
    assert await service.complete(actor, state, "code", "", "browser-two") == (None, "expired")
    assert not slack_sdk.calls
    assert await service.complete(actor, state, "code", "", "browser-one") == (bot.bot_id, "connected")
    assert [call[0] for call in slack_sdk.calls] == ["oauth.v2.access", "auth.test"]
    assert await service.complete(actor, state, "code", "", "browser-one") == (None, "expired")
    view = await service.view(actor, bot.bot_id)
    assert view.connected and view.team_id == "TLOCAL01" and view.bot_user_id == "UBOT001"
    assert "synthetic" not in view.model_dump_json()


@pytest.mark.parametrize("field,value", [
    ("app_id", "AOTHER01"), ("token_type", "user"), ("scope", "chat:write"),
    ("team", {}), ("is_enterprise_install", True), ("access_token", ""),
])
async def test_unexpected_oauth_result_never_establishes_an_installation(runtime, actor, slack_sdk, field, value):
    slack_sdk.oauth_overrides[field] = value
    bot = await configure(runtime, actor)
    state = await pending(runtime, actor, bot)
    assert await runtime.database.bot_slack.complete(actor, state, "code", "", "browser-one") == (
        bot.bot_id, "invalid_installation",
    )
    assert not (await runtime.database.bot_slack.view(actor, bot.bot_id)).connected


async def test_bot_token_must_match_the_oauth_workspace_and_user(runtime, actor, slack_sdk):
    slack_sdk.auth_overrides["user_id"] = "UOTHER01"
    bot = await configure(runtime, actor)
    state = await pending(runtime, actor, bot)
    assert await runtime.database.bot_slack.complete(actor, state, "code", "", "browser-one") == (
        bot.bot_id, "invalid_installation",
    )
    assert not (await runtime.database.bot_slack.view(actor, bot.bot_id)).connected


async def test_reconfiguration_invalidates_pending_consent(runtime, actor, slack_sdk):
    bot = await configure(runtime, actor)
    state = await pending(runtime, actor, bot)
    await runtime.database.bot_slack.configure(actor, bot.bot_id, BotSlackConfigure(
        revision=bot.revision, app_id="ATEST001", client_id="123.456",
        client_secret=SecretStr("replacement-secret"), signing_secret=SecretStr("replacement-signing"),
    ))
    assert await runtime.database.bot_slack.complete(actor, state, "code", "", "browser-one") == (None, "expired")
    assert not slack_sdk.calls


async def test_channel_selection_joins_public_channels_and_checks_private_membership(runtime, actor, slack_sdk):
    bot = await installed(runtime, actor)
    service = runtime.database.bot_slack
    listed = await service.channels(actor, bot.bot_id)
    assert len(listed.items) == 2 and not any(row.selected for row in listed.items)
    selected = await service.select_channels(actor, bot.bot_id, BotSlackChannelSelection(
        revision=bot.revision, channel_ids=["CPUBLIC1"], acknowledge_channel_readers=True,
    ))
    assert selected.selected_channels == ["CPUBLIC1"] and slack_sdk.channels["CPUBLIC1"]["is_member"]
    with pytest.raises(HTTPException) as private:
        await service.select_channels(actor, bot.bot_id, BotSlackChannelSelection(
            revision=selected.revision, channel_ids=["GPRIVATE1"], acknowledge_channel_readers=True,
        ))
    assert private.value.status_code == 409
    assert (await service.view(actor, bot.bot_id)).selected_channels == ["CPUBLIC1"]
    slack_sdk.channels["GPRIVATE1"]["is_member"] = True
    selected = await service.select_channels(actor, bot.bot_id, BotSlackChannelSelection(
        revision=selected.revision, channel_ids=["GPRIVATE1"], acknowledge_channel_readers=True,
    ))
    assert selected.selected_channels == ["GPRIVATE1"]
    disconnected = await service.disconnect(actor, bot.bot_id, BotSlackAction(revision=selected.revision))
    assert not disconnected.connected and not disconnected.selected_channels
    assert not any(method == "apps.uninstall" for method, _ in slack_sdk.calls)


async def test_concurrent_and_cancelled_readers_preserve_rotated_credentials(runtime, actor, slack_sdk):
    bot = await installed(runtime, actor)
    async with runtime.database.sessions.begin() as db:
        app = await db.get(BotSlackApp, bot.bot_id)
        installation = runtime.database.bot_slack.installed(app)
        installation.bot_token_expires_at = 1
        app.installation = runtime.security.seal(vars(installation))
    slack_sdk.hold_rotation = True
    first = asyncio.create_task(runtime.database.bot_slack.channels(actor, bot.bot_id))
    await asyncio.wait_for(slack_sdk.rotation_entered.wait(), 3)
    second = asyncio.create_task(runtime.database.bot_slack.channels(actor, bot.bot_id))
    first.cancel()
    slack_sdk.rotation_release.set()
    with pytest.raises(asyncio.CancelledError):
        await first
    assert (await second).items
    async with runtime.database.sessions() as db:
        saved = runtime.database.bot_slack.installed(await db.get(BotSlackApp, bot.bot_id))
    assert saved.bot_token == "synthetic-rotated" and saved.bot_refresh_token == "synthetic-next"
    assert len([body for method, body in slack_sdk.calls if body.get("grant_type") == "refresh_token"]) == 1


async def test_http_setup_is_typed_csrf_protected_and_callback_is_public(runtime, actor, slack_sdk):
    async with sign_in(runtime) as client:
        bot = (await create(runtime, actor)).bot
        response = await client.get(f"/api/bots/{bot.id}/slack")
        assert response.status_code == 200 and response.json()["configured"] is False
        response = await client.put(f"/api/bots/{bot.id}/slack/app", json={
            "revision": 1, "app_id": "ATEST001", "client_id": "123.456",
            "client_secret": "synthetic-client-secret", "signing_secret": "synthetic-signing-secret",
        })
        assert response.status_code == 200 and "synthetic" not in response.text
        client.headers.pop("X-Moyai-CSRF")
        assert (await client.post(f"/api/bots/{bot.id}/slack/oauth", json={"revision": 2})).status_code == 403
        client.cookies.clear()
        landing = await client.get(CALLBACK + "?state=%3Cscript%3E&code=synthetic-code")
        assert landing.status_code == 200 and "<script>" not in landing.text
        assert landing.headers["Referrer-Policy"] == "no-referrer"
        assert (await client.get("/oauth/bots/slack/complete?state=unknown")).status_code == 401
