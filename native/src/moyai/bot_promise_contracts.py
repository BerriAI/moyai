"""Promise lifecycle, independent of task execution and automation approval."""

from typing import Literal

from pydantic import AwareDatetime, Field

from .bot_contracts import BotInput, BotOutput

PromiseState = Literal["open", "delivered", "withdrawn", "unconfirmed"]
PromiseWakeStatus = Literal["queued", "blocked", "paused"]


class BotPromiseCreate(BotInput):
    outcome: str = Field(min_length=1, max_length=2000)
    owed_to: str = Field(min_length=1, max_length=1000)
    due_at: AwareDatetime | None = None
    request_key: str = Field(min_length=1, max_length=100)


class BotPromiseMutation(BotInput):
    version: int = Field(ge=1)
    request_key: str = Field(min_length=1, max_length=100)


class BotPromiseRedate(BotPromiseMutation):
    due_at: AwareDatetime
    note: str = Field(min_length=1, max_length=4000)


class BotPromiseClose(BotPromiseMutation):
    state: Literal["delivered", "withdrawn"]
    note: str = Field(min_length=1, max_length=4000)


class BotPromiseView(BotOutput):
    id: str
    bot_id: str
    task_id: str
    task_key: str
    task_deleted: bool
    outcome: str
    owed_to: str
    due_at: str
    state: PromiseState
    note: str
    redates: int
    version: int
    last_wake_status: PromiseWakeStatus | None
    can_manage: bool
    created_at: str
    updated_at: str


class BotPromiseList(BotOutput):
    items: list[BotPromiseView]
    next_before: str | None
