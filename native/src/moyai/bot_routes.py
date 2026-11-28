"""Authenticated bot controls. Runtime authority stays in the bot service."""

from fastapi import APIRouter, Depends

from .bot_contracts import (
    BotControl,
    BotCreate,
    BotEdit,
    BotList,
    BotMemberEdit,
    BotMemberRemove,
    BotSettings,
    BotSharing,
    BotSummary,
)
from .models import User


def routes(runtime, actor) -> APIRouter:
    router = APIRouter()
    bots = runtime.database.bots

    @router.get("/api/bots", operation_id="listBots")
    async def listing(archived: bool = False, user: User = Depends(actor)) -> BotList:
        return BotList(items=await bots.list(user, archived=archived))

    @router.post("/api/bots", operation_id="createBot")
    async def create(body: BotCreate, user: User = Depends(actor)) -> BotSettings:
        return await bots.create(user, body)

    @router.get("/api/bots/{bot_id}", operation_id="getBot")
    async def read(bot_id: str, user: User = Depends(actor)) -> BotSummary:
        return await bots.read(user, bot_id)

    @router.get("/api/bots/{bot_id}/settings", operation_id="getBotSettings")
    async def settings(bot_id: str, user: User = Depends(actor)) -> BotSettings:
        return await bots.settings(user, bot_id)

    @router.patch("/api/bots/{bot_id}/settings", operation_id="updateBotSettings")
    async def edit(bot_id: str, body: BotEdit, user: User = Depends(actor)) -> BotSettings:
        return await bots.edit(user, bot_id, body)

    @router.post("/api/bots/{bot_id}/control", operation_id="controlBot")
    async def control(bot_id: str, body: BotControl, user: User = Depends(actor)) -> BotSummary:
        return await bots.control(user, bot_id, body)

    @router.get("/api/bots/{bot_id}/sharing", operation_id="getBotSharing")
    async def sharing(bot_id: str, user: User = Depends(actor)) -> BotSharing:
        return await bots.sharing(user, bot_id)

    @router.put("/api/bots/{bot_id}/members", operation_id="setBotMember")
    async def set_member(bot_id: str, body: BotMemberEdit, user: User = Depends(actor)) -> BotSharing:
        return await bots.set_member(user, bot_id, body)

    @router.post("/api/bots/{bot_id}/members/remove", operation_id="removeBotMember")
    async def remove_member(bot_id: str, body: BotMemberRemove, user: User = Depends(actor)) -> BotSharing:
        return await bots.remove_member(user, bot_id, body)

    return router
