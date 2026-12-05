"""Typed board metadata routes; executing work uses native admission."""

from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response

from .bot_task_contracts import (
    BotTaskBoardEdit,
    BotTaskBoards,
    BotTaskBoardView,
    BotTaskClaim,
    BotTaskCreate,
    BotTaskEdit,
    BotTaskList,
    BotTaskMutation,
    BotTaskView,
    TaskStatus,
)
from .models import User


def routes(runtime, actor) -> APIRouter:
    router = APIRouter()
    tasks = runtime.database.bot_tasks

    @router.get("/api/bot-task-boards", operation_id="listBotTaskBoards")
    async def boards(response: Response, user: User = Depends(actor)) -> BotTaskBoards:
        response.headers["Cache-Control"] = "no-store"
        return await tasks.boards(user)

    @router.get("/api/bots/{bot_id}/tasks", operation_id="listBotTasks")
    async def listing(
        bot_id: UUID, response: Response, after: int = Query(default=0, ge=0),
        limit: int = Query(default=50, ge=1, le=100), status: TaskStatus | None = None,
        folder: str | None = Query(default=None, max_length=100),
        search: str = Query(default="", max_length=200), user: User = Depends(actor),
        assigned_to: str | None = Query(default=None, min_length=1, max_length=512),
        unassigned: bool = False,
    ) -> BotTaskList:
        response.headers["Cache-Control"] = "no-store"
        return await tasks.listing(
            user, str(bot_id), after=after, limit=limit, status=status, folder=folder, search=search,
            assigned_to=assigned_to, unassigned=unassigned,
        )

    @router.put("/api/bots/{bot_id}/task-board", operation_id="setBotTaskBoard")
    async def policy(
        bot_id: UUID, body: BotTaskBoardEdit, response: Response, user: User = Depends(actor),
    ) -> BotTaskBoardView:
        response.headers["Cache-Control"] = "no-store"
        return await tasks.policy(user, str(bot_id), body)

    @router.get("/api/bots/{bot_id}/task-board", operation_id="getBotTaskBoardPolicy")
    async def read_policy(
        bot_id: UUID, response: Response, user: User = Depends(actor),
    ) -> BotTaskBoardView:
        response.headers["Cache-Control"] = "no-store"
        return await tasks.policy(user, str(bot_id))

    @router.get("/api/bots/{bot_id}/tasks/{task_id}", operation_id="getBotTask")
    async def read(
        bot_id: UUID, task_id: UUID, response: Response, user: User = Depends(actor),
    ) -> BotTaskView:
        response.headers["Cache-Control"] = "no-store"
        return await tasks.read(user, str(bot_id), str(task_id))

    @router.post("/api/bots/{bot_id}/tasks", operation_id="createBotTask")
    async def create(
        bot_id: UUID, body: BotTaskCreate, response: Response, user: User = Depends(actor),
    ) -> BotTaskView:
        response.headers["Cache-Control"] = "no-store"
        return await tasks.mutate(user, str(bot_id), "create", body)

    @router.patch("/api/bots/{bot_id}/tasks/{task_id}", operation_id="updateBotTask")
    async def edit(
        bot_id: UUID, task_id: UUID, body: BotTaskEdit, response: Response, user: User = Depends(actor),
    ) -> BotTaskView:
        response.headers["Cache-Control"] = "no-store"
        return await tasks.mutate(user, str(bot_id), "update", body, task_id=str(task_id))

    @router.post("/api/bots/{bot_id}/tasks/{task_id}/delete", operation_id="deleteBotTask")
    async def delete(
        bot_id: UUID, task_id: UUID, body: BotTaskMutation, response: Response, user: User = Depends(actor),
    ) -> BotTaskView:
        response.headers["Cache-Control"] = "no-store"
        return await tasks.mutate(user, str(bot_id), "delete", body, task_id=str(task_id))

    @router.post("/api/bots/{bot_id}/tasks/{task_id}/claim", operation_id="claimBotTask")
    async def claim(
        bot_id: UUID, task_id: UUID, body: BotTaskClaim, response: Response, user: User = Depends(actor),
    ) -> BotTaskView:
        response.headers["Cache-Control"] = "no-store"
        return await tasks.mutate(user, str(bot_id), "claim", body, task_id=str(task_id))

    @router.post("/api/bots/{bot_id}/tasks/{task_id}/release", operation_id="releaseBotTask")
    async def release(
        bot_id: UUID, task_id: UUID, body: BotTaskMutation, response: Response, user: User = Depends(actor),
    ) -> BotTaskView:
        response.headers["Cache-Control"] = "no-store"
        return await tasks.mutate(user, str(bot_id), "release", body, task_id=str(task_id))

    return router
