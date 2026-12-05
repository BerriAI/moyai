"""Durable ticket metadata is separate from execution and conversation access."""



from moyai.bot_task_contracts import (
    BotTaskCreate,
    BotTaskEdit,
)


async def ticket(runtime, actor, bot_id, key="ticket", **fields):
    return await runtime.database.bot_tasks.mutate(actor, bot_id, "create", BotTaskCreate(
        request_key=key, title=fields.pop("title", "Check release evidence"), **fields,
    ))


async def edit(runtime, actor, task, key="edit", **fields):
    return await runtime.database.bot_tasks.mutate(actor, task.bot_id, "update", BotTaskEdit(
        request_key=key, version=task.version, **fields,
    ), task_id=task.id)
