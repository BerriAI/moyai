"""Bot administration API contracts; the generated client consumes these."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

BotAvatar = Literal["moyai", "spark", "code", "compass"]
BotState = Literal["active", "paused", "archived"]
BotPermission = Literal["use", "configure", "share"]


class BotOutput(BaseModel):
    model_config = ConfigDict(extra="forbid", json_schema_serialization_defaults_required=True)


class BotInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class BotPermissions(BotOutput):
    can_use: bool = False
    can_configure: bool = False
    can_share: bool = False


class BotCreate(BotInput):
    request_key: str = Field(min_length=1, max_length=100)
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=1000)
    avatar: BotAvatar = "moyai"
    instructions: str = Field(default="", max_length=32000)


class BotEdit(BotInput):
    revision: int = Field(ge=1)
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(max_length=1000)
    avatar: BotAvatar
    instructions: str = Field(max_length=32000)


class BotControl(BotInput):
    revision: int = Field(ge=1)
    action: Literal["pause", "resume", "archive", "unarchive"]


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
    shared: bool
    created_at: str
    updated_at: str


class BotList(BotOutput):
    items: list[BotSummary]


class BotSettings(BotOutput):
    bot: BotSummary
    instructions: str
    creator_name: str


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


class BotMemberEdit(BotInput):
    revision: int = Field(ge=1)
    username: str = Field(min_length=1, max_length=200)
    permissions: BotPermissions
    acknowledge_history: bool = False

    @model_validator(mode="after")
    def some_permission(self):
        if not any(self.permissions.model_dump().values()):
            raise ValueError("Choose a permission, or remove this person's access.")
        return self


class BotMemberRemove(BotInput):
    revision: int = Field(ge=1)
    user_id: str = Field(min_length=1, max_length=512)
