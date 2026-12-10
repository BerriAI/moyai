"""Bot administration API contracts; the generated client consumes these."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

BotAvatar = Literal["moyai", "spark", "code", "compass"]
BotState = Literal["active", "paused", "archived", "deleting", "deleted"]
BotPermission = Literal["use", "configure", "share"]


class BotOutput(BaseModel):
    model_config = ConfigDict(extra="forbid", json_schema_serialization_defaults_required=True)


class BotInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class BotPermissions(BotOutput):
    can_use: bool = False
    can_configure: bool = False
    can_share: bool = False


class BotDefinition(BotInput):
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=1000)
    avatar: BotAvatar = "moyai"
    instructions: str = Field(default="", max_length=32000)


class BotCreate(BotDefinition):
    request_key: str = Field(min_length=1, max_length=100)


class BotEdit(BotInput):
    revision: int = Field(ge=1)
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(max_length=1000)
    avatar: BotAvatar
    instructions: str = Field(max_length=32000)


class BotControl(BotInput):
    revision: int = Field(ge=1)
    action: Literal["pause", "resume", "archive", "unarchive", "restart"]


class BotDelete(BotInput):
    revision: int = Field(ge=1)
    request_key: str = Field(min_length=8, max_length=100)
    confirm_name: str = Field(min_length=1, max_length=100)


class BotDeletion(BotOutput):
    bot_id: str
    state: Literal["deleting", "deleted"]


class BotSummary(BotOutput):
    id: str
    owner_id: str
    name: str
    description: str
    avatar: BotAvatar
    state: BotState
    revision: int
    permissions: BotPermissions
    can_archive: bool
    can_manage_usage: bool = False
    can_delete: bool = False
    conversation_scope: Literal["audience", "bot"] = "audience"
    shared: bool
    created_at: str
    updated_at: str


class BotList(BotOutput):
    items: list[BotSummary]


class BotConversation(BotOutput):
    bot: BotSummary
    role: Literal["coordinator", "child"]
    can_send: bool


class BotChatRecord(BotOutput):
    session_id: str
    title: str
    created_at: str
    current: bool


class BotChatHistory(BotOutput):
    items: list[BotChatRecord]
    next_cursor: str | None


BotWorkFilter = Literal["all", "active", "waiting", "inactive"]
BotWorkStatus = Literal["idle", "queued", "starting", "running", "saving", "stopping", "waiting", "failed", "stopped"]


class BotWorkItem(BotOutput):
    session_id: str
    title: str
    role: Literal["coordinator", "child"]
    status: BotWorkStatus
    created_at: str
    updated_at: str


class BotWorkList(BotOutput):
    items: list[BotWorkItem]
    next_cursor: str | None


BotWorkScope = Literal["all", "mine", "shared"]


class BotOverviewItem(BotWorkItem):
    bot_id: str
    bot_name: str
    bot_avatar: BotAvatar


class BotOverview(BotOutput):
    items: list[BotOverviewItem]
    next_cursor: str | None


class BotSettings(BotOutput):
    bot: BotSummary
    instructions: str
    creator_name: str


class BotModels(BotOutput):
    bot_id: str
    revision: int
    coordinator_model: str
    child_model: str | None
    available_models: list[str]


class BotModelsEdit(BotInput):
    revision: int = Field(ge=1)
    coordinator_model: str = Field(min_length=1, max_length=200)
    child_model: str | None = Field(max_length=200)


class BotAutomationPolicyView(BotOutput):
    bot_id: str
    revision: int
    auto_approve: bool


class BotAutomationPolicyEdit(BotInput):
    revision: int = Field(ge=1)
    auto_approve: bool


class BotMemoryFiles(BotOutput):
    scope_id: str
    memory_scope: Literal["audience", "bot"]
    paths: list[str]
    truncated: bool
    can_delete: bool


class BotMemoryFile(BotOutput):
    scope_id: str
    path: str
    content: str
    version: str
    truncated: bool


class BotMemoryDelete(BotInput):
    scope_id: str = Field(pattern=r"^[0-9a-f]{64}$")
    path: str = Field(min_length=1, max_length=1024)
    version: str = Field(min_length=1, max_length=200)
    request_key: str = Field(min_length=1, max_length=100)


class BotMemoryDeleted(BotOutput):
    deleted: bool
    replayed: bool


class BotMember(BotOutput):
    user_id: str
    name: str
    username: str
    creator: bool
    permissions: BotPermissions


class BotSharing(BotOutput):
    bot_id: str
    revision: int
    members: list[BotMember]
    exposure: list[str]
    member_lookup: Literal["email", "gateway_user_id", "username"] = "username"


class BotMemberEdit(BotInput):
    revision: int = Field(ge=1)
    username: str | None = Field(default=None, min_length=1, max_length=254)
    user_id: str | None = Field(default=None, min_length=1, max_length=512)
    permissions: BotPermissions
    acknowledge_history: bool = False

    @model_validator(mode="after")
    def some_permission(self):
        if (self.username is None) == (self.user_id is None):
            raise ValueError("Provide a sign-in name to add someone, or a user ID to edit existing access.")
        if not any(self.permissions.model_dump().values()):
            raise ValueError("Choose a permission, or remove this person's access.")
        return self


class BotMemberRemove(BotInput):
    revision: int = Field(ge=1)
    user_id: str = Field(min_length=1, max_length=512)


class BotPersonalConnectionGrant(BotInput):
    revision: int = Field(ge=1)
    connection_id: str = Field(min_length=1, max_length=36)
    connection_revision: int = Field(ge=1)
    acknowledge_access: bool = False


class BotConnectionAdd(BotPersonalConnectionGrant):
    read_only: bool = True
    require_approval: bool = True
    allowed_tools: list[str] | None = Field(default=None, max_length=200)
    slack_allowed: bool = False

    @model_validator(mode="after")
    def valid_tools(self):
        if self.allowed_tools is not None and (
            not self.allowed_tools or any(not name.strip() or len(name) > 200 for name in self.allowed_tools)
            or len(set(self.allowed_tools)) != len(self.allowed_tools)
        ):
            raise ValueError("Choose distinct, nonempty tool names, or leave the existing tool policy unchanged.")
        return self


class BotConnectionRevoke(BotInput):
    revision: int = Field(ge=1)


class BotConnectionAccess(BotOutput):
    id: str
    bot_id: str
    bot_name: str | None = None
    connection_id: str
    name: str
    kind: str
    giver_id: str
    giver_name: str
    read_only: bool
    require_approval: bool
    slack_allowed: bool
    allowed_tools: list[str] | None
    revision: int
    status: Literal["available", "unavailable", "revoked"]
    can_revoke: bool
    created_at: str
    updated_at: str


class BotConnections(BotOutput):
    bot_id: str
    revision: int
    can_add: bool
    can_give_personal: bool
    personal_connection_kinds: list[str]
    items: list[BotConnectionAccess]


class BotConnectionRemoved(BotOutput):
    id: str
    revision: int
