from fastapi import APIRouter, Depends, HTTPException

from .dot_contracts import DotItemEdit, DotItemsView, DotItemView, DotView
from .dot_notifications import DotNotificationEdit, DotNotifications, DotNotificationSettings
from .dot_status import DotActivityView
from .dot_status import read as read_activity
from .models import User
from .workspace_features import feature_enabled


def routes(runtime, actor) -> APIRouter:
    def on() -> None:
        if runtime.database.dots.off:
            raise HTTPException(404, "Your Dot is off for now.")

    router = APIRouter(dependencies=[Depends(on)])
    notifications = DotNotifications(runtime)

    async def attention_available() -> bool:
        if runtime.product_automations is None:
            return False
        async with runtime.database.sessions() as db:
            return await feature_enabled(db, "automations")

    @router.get("/api/dot/notifications", operation_id="getDotNotifications")
    async def notification_settings(user: User = Depends(actor)) -> DotNotificationSettings:
        return await notifications.read(user)

    @router.patch("/api/dot/notifications", operation_id="updateDotNotifications")
    async def edit_notifications(body: DotNotificationEdit, user: User = Depends(actor)) -> DotNotificationSettings:
        return await notifications.edit(user, body)

    @router.get("/api/dot", operation_id="getPersonalDot")
    async def read(user: User = Depends(actor)) -> DotView:
        return DotView(
            session_id=await runtime.database.dots.read(user),
            attention_available=await attention_available(),
        )

    @router.post("/api/dot", operation_id="openPersonalDot")
    async def open_dot(user: User = Depends(actor)) -> DotView:
        return DotView(
            session_id=await runtime.database.dots.open(user),
            attention_available=await attention_available(),
        )

    @router.get("/api/dot/items", operation_id="listDotItems")
    async def items(user: User = Depends(actor)) -> DotItemsView:
        return await runtime.database.dots.discovery.list(user)

    @router.get("/api/dot/activity", operation_id="getDotActivity")
    async def activity(user: User = Depends(actor)) -> DotActivityView:
        return await read_activity(runtime.database, user, runtime.product_automations)

    @router.patch("/api/dot/items/{identity}", operation_id="editDotItem")
    async def edit(identity: str, body: DotItemEdit, user: User = Depends(actor)) -> DotItemView:
        return await runtime.database.dots.discovery.edit(user, identity, body)

    return router
