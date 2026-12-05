"""Human review and publication, with a read-only signed public preview."""

import re
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request

from .bot_contracts import BotSettings
from .bot_template_contracts import (
    BotTemplateChanged,
    BotTemplateControl,
    BotTemplateEdit,
    BotTemplateLink,
    BotTemplateLinkCopy,
    BotTemplateLinkCreate,
    BotTemplateLinkRead,
    BotTemplatePage,
    BotTemplateRename,
    BotTemplateSnapshot,
    BotTemplateStart,
    BotTemplateView,
)
from .models import User


def public_landing(request: Request) -> bool:
    path = request.url.path
    if request.method == "POST":
        return path == "/api/public/bot-template-preview"
    if request.method not in {"GET", "HEAD"}:
        return False
    return path in {"/bot-template", "/assets/appearance.js"} or bool(re.fullmatch(
        r"/assets/[^/]+-[A-Za-z0-9_-]{8,}\.(?:js|css|woff2?|png|svg|jpe?g|webp|ico)", path,
    ))


def routes(runtime, actor) -> APIRouter:
    router = APIRouter()
    templates = runtime.database.bot_templates

    @router.post("/api/bots/{bot_id}/template-drafts", operation_id="draftBotTemplate")
    async def draft(
        bot_id: UUID, body: BotTemplateStart, request: Request, user: User = Depends(actor),
    ) -> BotTemplateView:
        return await templates.start(
            user, str(bot_id), body, received_at=getattr(request.state, "moyai_received_at", None),
        )

    @router.get("/api/bot-templates", operation_id="listBotTemplates")
    async def listing(
        view: Literal["all", "mine", "organization"] = "all",
        before: UUID | None = None, limit: int = Query(50, ge=1, le=100), user: User = Depends(actor),
    ) -> BotTemplatePage:
        return await templates.listing(user, view=view, before=str(before) if before else None, limit=limit)

    @router.get("/api/bot-templates/{template_id}", operation_id="getBotTemplate")
    async def read(template_id: UUID, user: User = Depends(actor)) -> BotTemplateView:
        return await templates.read(user, str(template_id))

    @router.put("/api/bot-templates/{template_id}", operation_id="editBotTemplate")
    async def edit(template_id: UUID, body: BotTemplateEdit, user: User = Depends(actor)) -> BotTemplateView:
        return await templates.edit(user, str(template_id), body)

    @router.put("/api/bot-templates/{template_id}/name", operation_id="renameBotTemplate")
    async def rename(template_id: UUID, body: BotTemplateRename, user: User = Depends(actor)) -> BotTemplateView:
        return await templates.rename(user, str(template_id), body)

    @router.post("/api/bot-templates/{template_id}/control", operation_id="controlBotTemplate")
    async def control(template_id: UUID, body: BotTemplateControl, user: User = Depends(actor)) -> BotTemplateChanged:
        return await templates.control(user, str(template_id), body)

    @router.post("/api/bot-templates/{template_id}/public-link", operation_id="publishBotTemplateLink")
    async def public_link(
        template_id: UUID, body: BotTemplateLinkCreate, user: User = Depends(actor),
    ) -> BotTemplateLink:
        return await templates.public_link(user, str(template_id), body)

    @router.post("/api/public/bot-template-preview", operation_id="previewBotTemplateLink")
    async def preview(body: BotTemplateLinkRead) -> BotTemplateSnapshot:
        # No actor, database writes, auto-creation, or network calls. The token
        # arrives in a bounded body instead of a path/query/access-log field.
        return templates.preview_link(body.token)

    @router.post("/api/bot-templates/copy-public", operation_id="copyPublicBotTemplate")
    async def copy_public(body: BotTemplateLinkCopy, user: User = Depends(actor)) -> BotSettings:
        return await templates.copy_link(user, body)

    return router
