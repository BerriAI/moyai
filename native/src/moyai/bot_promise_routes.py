"""Board-readable commitments with bot-use authority for manual lifecycle edits."""

from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response

from .bot_promise_contracts import (
    BotPromiseClose,
    BotPromiseList,
    BotPromiseRedate,
    BotPromiseView,
    PromiseState,
)
from .models import User


def routes(runtime, actor) -> APIRouter:
    router = APIRouter()
    promises = runtime.database.bot_promises

    @router.get("/api/bots/{bot_id}/promises", operation_id="listBotPromises")
    async def listing(
        bot_id: UUID, response: Response, state: PromiseState | None = "open",
        task_id: UUID | None = None, before: UUID | None = None,
        limit: int = Query(default=50, ge=1, le=100), user: User = Depends(actor),
    ) -> BotPromiseList:
        response.headers["Cache-Control"] = "no-store"
        return await promises.listing(
            user, str(bot_id), state=state, task_id=str(task_id) if task_id else None,
            before=str(before) if before else None, limit=limit,
        )

    @router.post("/api/bots/{bot_id}/promises/{promise_id}/redate", operation_id="redateBotPromise")
    async def redate(
        bot_id: UUID, promise_id: UUID, body: BotPromiseRedate, response: Response, user: User = Depends(actor),
    ) -> BotPromiseView:
        response.headers["Cache-Control"] = "no-store"
        return await promises.mutate(user, str(bot_id), body, promise_id=str(promise_id))

    @router.post("/api/bots/{bot_id}/promises/{promise_id}/close", operation_id="closeBotPromise")
    async def close(
        bot_id: UUID, promise_id: UUID, body: BotPromiseClose, response: Response, user: User = Depends(actor),
    ) -> BotPromiseView:
        response.headers["Cache-Control"] = "no-store"
        return await promises.mutate(user, str(bot_id), body, promise_id=str(promise_id))

    return router
