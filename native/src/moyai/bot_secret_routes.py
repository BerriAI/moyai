"""Typed requester consent and revocable references; no secret-value payloads."""

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response
from pydantic import Field

from .bot_contracts import BotInput
from .bot_secret_grants import BotSecretAccess, BotSecretAccessPage, BotSecretGrantRevoke, BotSecretGrants
from .bot_secret_requests import BotSecretRequestDecision, BotSecretRequestPage, BotSecretRequestView
from .database import Database
from .models import User


class BotSecretRequestDecline(BotInput):
    revision: int = Field(ge=1)


def routes(database: Database, actor) -> APIRouter:
    router = APIRouter()

    def service(response: Response) -> BotSecretGrants:
        response.headers["Cache-Control"] = "no-store"
        if database.bot_secret_grants is None:
            raise HTTPException(503, "Personal bot access requires the canonical credential broker.")
        return database.bot_secret_grants

    @router.get("/api/bot-secret-requests", operation_id="listBotSecretRequests")
    async def listing(
        response: Response, before: int | None = Query(default=None, ge=1),
        session_id: UUID | None = None, limit: int = Query(default=20, ge=1, le=50), user: User = Depends(actor),
    ) -> BotSecretRequestPage:
        return await service(response).requests.listing(
            user, before=before, session_id=str(session_id) if session_id else None, limit=limit,
        )

    @router.get("/api/bot-secret-requests/{request_id}", operation_id="getBotSecretRequest")
    async def review(
        response: Response, request_id: int = Path(ge=1), user: User = Depends(actor),
    ) -> BotSecretRequestView:
        return await service(response).requests.review(user, request_id)

    @router.post("/api/bot-secret-requests/{request_id}/give", operation_id="giveBotRequestedSecret")
    async def give(
        response: Response, body: BotSecretRequestDecision, request_id: int = Path(ge=1), user: User = Depends(actor),
    ) -> BotSecretRequestView:
        requests = service(response).requests
        try:
            await requests.decide(user, request_id, revision=body.revision, approval=body)
        except PermissionError:
            raise HTTPException(409, "The original request changed. Review access again.") from None
        return await requests.review(user, request_id)

    @router.post("/api/bot-secret-requests/{request_id}/decline", operation_id="declineBotRequestedSecret")
    async def decline(
        response: Response, body: BotSecretRequestDecline, request_id: int = Path(ge=1), user: User = Depends(actor),
    ) -> BotSecretRequestView:
        requests = service(response).requests
        try:
            await requests.decide(user, request_id, revision=body.revision, approval=None)
        except PermissionError:
            raise HTTPException(409, "The original request changed. Review access again.") from None
        return await requests.review(user, request_id)

    @router.get("/api/bot-secret-grants/given", operation_id="listGivenBotSecrets")
    async def given(
        response: Response, after: UUID | None = None, limit: int = Query(default=50, ge=1, le=100),
        user: User = Depends(actor),
    ) -> BotSecretAccessPage:
        return await service(response).given(user, after=str(after) if after else None, limit=limit)

    @router.get("/api/bots/{bot_id}/secret-grants", operation_id="listBotSecretGrants")
    async def grants(bot_id: UUID, response: Response, user: User = Depends(actor)) -> list[BotSecretAccess]:
        return await service(response).list(user, str(bot_id))

    @router.post("/api/bots/{bot_id}/secret-grants/{grant_id}/revoke", operation_id="revokeBotSecretGrant")
    async def revoke(
        bot_id: UUID, grant_id: UUID, response: Response, body: BotSecretGrantRevoke, user: User = Depends(actor),
    ) -> BotSecretAccess:
        return await service(response).revoke(user, str(bot_id), str(grant_id), body)

    return router
