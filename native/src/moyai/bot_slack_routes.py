"""Authenticated setup and cookie-bound Slack OAuth callbacks."""

import html
from urllib.parse import urlencode

from app.coordinator_handoff import MAX_EVENT_BYTES, bounded_body
from app.public_url import app_path, cookie_name
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import HTMLResponse, RedirectResponse

from .bot_slack_contracts import (
    BotSlackAction,
    BotSlackChannels,
    BotSlackChannelSelection,
    BotSlackConfigure,
    BotSlackHookResponse,
    BotSlackOAuthStart,
    BotSlackPolicySelection,
    BotSlackSetup,
    BotSlackView,
)
from .bot_slack_installations import CALLBACK
from .models import User

CONTINUE = "/oauth/bots/slack/continue.js"


def public_landing(request: Request) -> bool:
    return request.method == "GET" and request.url.path in {CALLBACK, CONTINUE}


def routes(runtime, actor) -> APIRouter:
    router = APIRouter()
    installations = runtime.database.bot_slack
    from .bot_slack_events import BotSlackEvents
    events = BotSlackEvents(runtime.database)

    @router.post("/hooks/bots/{bot_id}/slack", operation_id="receiveBotSlackEvent")
    async def receive(bot_id: str, request: Request) -> BotSlackHookResponse:
        return await events.receive(bot_id, await bounded_body(request, MAX_EVENT_BYTES), request.headers)

    def session(request: Request) -> str:
        name = "workspace_session" if runtime.product_identity is not None else "moyai_session"
        return request.cookies.get(cookie_name(name, runtime.settings.public_url), "")

    @router.get("/api/bots/{bot_id}/slack", operation_id="getBotSlack")
    async def view(bot_id: str, user: User = Depends(actor)) -> BotSlackView:
        return await installations.view(user, bot_id)

    @router.get("/api/bots/{bot_id}/slack/setup", operation_id="getBotSlackSetup")
    async def setup(bot_id: str, user: User = Depends(actor)) -> BotSlackSetup:
        return await installations.setup(user, bot_id)

    @router.put("/api/bots/{bot_id}/slack/app", operation_id="configureBotSlack")
    async def configure(bot_id: str, body: BotSlackConfigure, user: User = Depends(actor)) -> BotSlackView:
        return await installations.configure(user, bot_id, body)

    @router.post("/api/bots/{bot_id}/slack/oauth", operation_id="authorizeBotSlack")
    async def authorize(
        bot_id: str, body: BotSlackAction, request: Request, user: User = Depends(actor),
    ) -> BotSlackOAuthStart:
        return BotSlackOAuthStart(url=await installations.start(user, bot_id, body, session(request)))

    @router.get("/api/bots/{bot_id}/slack/channels", operation_id="listBotSlackChannels")
    async def channels(
        bot_id: str, cursor: str = Query(default="", max_length=1000), user: User = Depends(actor),
    ) -> BotSlackChannels:
        return await installations.channels(user, bot_id, cursor)

    @router.put("/api/bots/{bot_id}/slack/channels", operation_id="selectBotSlackChannels")
    async def select_channels(
        bot_id: str, body: BotSlackChannelSelection, user: User = Depends(actor),
    ) -> BotSlackView:
        return await installations.select_channels(user, bot_id, body)

    @router.post("/api/bots/{bot_id}/slack/disconnect", operation_id="disconnectBotSlack")
    async def disconnect(bot_id: str, body: BotSlackAction, user: User = Depends(actor)) -> BotSlackView:
        return await installations.disconnect(user, bot_id, body)

    @router.put("/api/bots/{bot_id}/slack/policy", operation_id="selectBotSlackPolicy")
    async def select_policy(
        bot_id: str, body: BotSlackPolicySelection, user: User = Depends(actor),
    ) -> BotSlackView:
        return await installations.select_policy(user, bot_id, body)

    @router.get(CALLBACK, include_in_schema=False)
    async def callback(
        state: str = Query(default="", max_length=200),
        code: str = Query(default="", max_length=8192),
        error: str = Query(default="", max_length=200),
    ) -> Response:
        # A first-party navigation restores Strict cookies before redemption.
        url = app_path(runtime.settings.public_url, "/oauth/bots/slack/complete") + "?" + urlencode({
            "state": state, "code": code, "error": error,
        })
        script = app_path(runtime.settings.public_url, CONTINUE)
        return HTMLResponse(
            '<!doctype html><html lang="en"><head><meta charset="utf-8">'
            '<meta name="referrer" content="no-referrer"><title>Connecting Slack · Moyai</title>'
            f'<script src="{html.escape(script, quote=True)}" defer></script></head>'
            '<body><h1>Completing your Slack connection…</h1>'
            f'<a id="continue" href="{html.escape(url, quote=True)}">Continue to Moyai</a></body></html>',
            headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
        )

    @router.get(CONTINUE, include_in_schema=False)
    async def continue_script() -> Response:
        return Response(
            "window.location.replace(document.getElementById('continue').href);",
            media_type="application/javascript", headers={"Cache-Control": "no-store"},
        )

    @router.get("/oauth/bots/slack/complete", include_in_schema=False)
    async def complete(
        request: Request, user: User = Depends(actor),
        state: str = Query(default="", max_length=200),
        code: str = Query(default="", max_length=8192),
        error: str = Query(default="", max_length=200),
    ) -> Response:
        try:
            bot_id, status = await installations.complete(user, state, code, error, session(request))
        except HTTPException:
            bot_id, status = None, "expired"
        destination = f"bots/{bot_id}/slack" if bot_id else "bots"
        return RedirectResponse(
            app_path(runtime.settings.public_url, f"/?bot_slack={status}#{destination}"),
            status_code=303, headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
        )

    return router
