"""Typed original-requester account consent and canonical grant revocation."""

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response

from .bot_connection_contracts import (
    BotConnectionDecisionInput,
    BotConnectionDecisionPage,
    BotConnectionDecisionView,
)
from .database import Database
from .models import User


def routes(database: Database, actor) -> APIRouter:
    router = APIRouter()
    decisions = database.bot_connection_decisions

    @router.get("/api/bot-connection-decisions", operation_id="listBotConnectionDecisions")
    async def listing(
        response: Response, before: int | None = Query(default=None, ge=1),
        session_id: UUID | None = None, limit: int = Query(default=20, ge=1, le=50), user: User = Depends(actor),
    ) -> BotConnectionDecisionPage:
        response.headers["Cache-Control"] = "no-store"
        return await decisions.listing(user, before=before, session_id=str(session_id) if session_id else None, limit=limit)

    @router.get("/api/bot-connection-decisions/{request_id}", operation_id="getBotConnectionDecision")
    async def review(
        response: Response, request_id: int = Path(ge=1), user: User = Depends(actor),
    ) -> BotConnectionDecisionView:
        response.headers["Cache-Control"] = "no-store"
        return await decisions.review(user, request_id)

    @router.post("/api/bot-connection-decisions/{request_id}/decide", operation_id="decideBotConnectionDecision")
    async def decide(
        response: Response, body: BotConnectionDecisionInput, request_id: int = Path(ge=1), user: User = Depends(actor),
    ) -> BotConnectionDecisionView:
        response.headers["Cache-Control"] = "no-store"
        try:
            await decisions.decide(user, request_id, body.decision)
        except PermissionError:
            raise HTTPException(409, "The original request changed. Review access again.") from None
        return await decisions.review(user, request_id)

    return router
