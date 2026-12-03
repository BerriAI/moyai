"""Configurer-only secure decisions over the shared bot credential writer."""

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response

from .bot_secret_changes import (
    BotSecretChangeDecision,
    BotSecretChangePage,
    BotSecretChanges,
    BotSecretChangeView,
)
from .database import Database
from .models import User
from .product_secrets import SecretRoute


def routes(database: Database, actor) -> APIRouter:
    router = APIRouter(route_class=SecretRoute)

    def service(response: Response) -> BotSecretChanges:
        response.headers["Cache-Control"] = "no-store"
        if database.bot_secrets is None:
            raise HTTPException(503, "Bot secrets require the canonical credential broker.")
        return database.bot_secrets.changes

    @router.get("/api/bots/{bot_id}/secret-changes", operation_id="listBotSecretChanges")
    async def listing(
        bot_id: UUID, response: Response, before: int | None = Query(default=None, ge=1),
        limit: int = Query(default=20, ge=1, le=50), session_id: UUID | None = None, user: User = Depends(actor),
    ) -> BotSecretChangePage:
        return await service(response).listing(
            user, str(bot_id), before=before, session_id=str(session_id) if session_id else None, limit=limit,
        )

    @router.get("/api/bot-secret-changes/{request_id}", operation_id="getBotSecretChange")
    async def review(
        response: Response, request_id: int = Path(ge=1), user: User = Depends(actor),
    ) -> BotSecretChangeView:
        return await service(response).review(user, request_id)

    @router.post("/api/bot-secret-changes/{request_id}/decide", operation_id="decideBotSecretChange")
    async def decide(
        response: Response, body: BotSecretChangeDecision, request_id: int = Path(ge=1), user: User = Depends(actor),
    ) -> BotSecretChangeView:
        changes = service(response)
        try:
            await changes.decide(user, request_id, body)
        except PermissionError:
            raise HTTPException(409, "The original request changed. Use Secrets settings or request a new review.") from None
        return await changes.review(user, request_id)

    return router
