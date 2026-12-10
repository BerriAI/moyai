"""Typed task-board contracts, separate from execution status and planning."""

from typing import Annotated, Literal
from uuid import UUID

from pydantic import Field, field_validator, model_validator

from .bot_contracts import BotInput, BotOutput

TaskStatus = Literal["up_next", "working", "in_review", "complete", "canceled"]
TaskPriority = Literal["urgent", "high", "normal", "low"]
TaskVisibility = Literal["private", "organization"]
TaskTag = Annotated[str, Field(min_length=1, max_length=60)]


class BotTaskBoardView(BotOutput):
    bot_id: str
    name: str
    visibility: TaskVisibility
    revision: int
    can_edit: bool
    can_share: bool
    can_open_bot: bool
    organization_available: bool
    assignee_lookup: Literal["email", "gateway_user_id", "username"] = "username"


class BotTaskBoards(BotOutput):
    items: list[BotTaskBoardView]


class BotTaskBoardEdit(BotInput):
    revision: int = Field(ge=1)
    visibility: TaskVisibility
    acknowledge_shared_content: bool = False


class BotTaskAssigneeInput(BotInput):
    user_id: str | None = Field(default=None, min_length=1, max_length=512)
    username: str | None = Field(
        default=None, min_length=1, max_length=254,
        description="Exact sign-in email, or LiteLLM Gateway user ID where the gateway signs everyone in.",
    )

    @model_validator(mode="after")
    def one_identity(self):
        if (self.user_id is None) == (self.username is None):
            raise ValueError("Choose one existing person by user ID or exact sign-in name.")
        return self


class BotTaskAssigneeView(BotOutput):
    user_id: str
    name: str


class BotTaskView(BotOutput):
    id: str
    bot_id: str
    key: str
    number: int
    title: str
    description: str
    status: TaskStatus
    priority: TaskPriority
    folder: str
    tags: list[str]
    depends_on: list[str]
    blocked_by: list[str]
    version: int
    deleted: bool
    claimed: bool
    session_id: str | None
    assignee: BotTaskAssigneeView | None = None
    created_at: str
    updated_at: str


class BotTaskList(BotOutput):
    board: BotTaskBoardView
    items: list[BotTaskView]
    next_after: int | None


class TaskContent(BotInput):
    title: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=32000)
    status: TaskStatus = "up_next"
    priority: TaskPriority = "normal"
    folder: str = Field(default="", max_length=100)
    tags: list[TaskTag] = Field(default_factory=list, max_length=20)
    depends_on: list[UUID] = Field(default_factory=list, max_length=100)
    assignee: BotTaskAssigneeInput | None = Field(
        default=None,
        description="Optional responsible person. Assignment grants no access, sends no notification, and is separate from a session claim.",
    )

    @field_validator("tags", "depends_on")
    @classmethod
    def unique(cls, value):
        if len(value) != len(set(value)):
            raise ValueError("Use each tag or dependency only once.")
        return value


class BotTaskCreate(TaskContent):
    request_key: str = Field(min_length=1, max_length=100)


class BotTaskMutation(BotInput):
    version: int = Field(ge=1)
    request_key: str = Field(min_length=1, max_length=100)


class BotTaskEdit(BotTaskMutation):
    title: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=32000)
    status: TaskStatus | None = None
    priority: TaskPriority | None = None
    folder: str | None = Field(default=None, max_length=100)
    tags: list[TaskTag] | None = Field(default=None, max_length=20)
    depends_on: list[UUID] | None = Field(default=None, max_length=100)
    assignee: BotTaskAssigneeInput | None = Field(
        default=None,
        description="Omit to preserve assignment; null clears it. A person is separate from the child-session claim. This grants no access or notification.",
    )

    @field_validator("tags", "depends_on")
    @classmethod
    def unique(cls, value):
        if value is not None and len(value) != len(set(value)):
            raise ValueError("Use each tag or dependency only once.")
        return value


class BotTaskClaim(BotTaskMutation):
    session_id: UUID


class BotTaskAssignment(BotInput):
    task_id: UUID
    version: int = Field(ge=1)


class BotTaskDispatched(BotOutput):
    session_id: str
    name: str
