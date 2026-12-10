"""Supplementary OAuth contract checks using the actual SDK against local HTTP.

These controlled Slack responses do not establish live workspace installation.
"""

import asyncio
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest_asyncio
from aiohttp import web
from slack_sdk.web.async_client import AsyncWebClient
from test_bots import create

from moyai.bot_slack_contracts import BotSlackAction, BotSlackConfigure
from moyai.bot_slack_installations import CALLBACK, SCOPES


@pytest_asyncio.fixture
async def slack_sdk(runtime, monkeypatch):
    runtime.settings.public_url = "https://moyai.example.test"
    state = SimpleNamespace(
        calls=[], oauth_overrides={}, auth_overrides={}, error=None, error_headers={},
        rotation_entered=asyncio.Event(), rotation_release=asyncio.Event(), hold_rotation=False,
        messages=[], post_mode="confirmed", post_overrides={},
        post_entered=asyncio.Event(), post_release=asyncio.Event(),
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
            return web.json_response({"ok": True, "channel": state.channels[body["channel"]]})
        if method == "conversations.join":
            state.channels[body["channel"]]["is_member"] = True
            return web.json_response({"ok": True, "channel": state.channels[body["channel"]]})
        if method == "chat.postEphemeral":
            return web.json_response({"ok": True, "message_ts": "1795900002.000001"})
        if method == "chat.postMessage":
            state.post_entered.set()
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
        client_secret="synthetic-client-secret", signing_secret="synthetic-signing-secret",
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
