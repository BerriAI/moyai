"""Generated contracts for template review, publication and independent copies."""

from typing import Literal

from pydantic import ConfigDict, Field

from .bot_contracts import BotAvatar, BotCreate, BotInput, BotOutput


class BotTemplateContent(BotInput):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(min_length=1, max_length=1000)
    instructions: str = Field(min_length=1, max_length=32000)
    avatar: BotAvatar = "moyai"


class BotTemplateStart(BotInput):
    revision: int = Field(ge=1)
    request_key: str = Field(min_length=1, max_length=100)


class BotTemplateView(BotOutput):
    id: str
    revision: int
    visibility: Literal["private", "organization"]
    content: BotTemplateContent | None
    author_name: str
    created_at: str
    updated_at: str
    can_edit: bool
    can_rename: bool
    can_delete: bool
    can_publish: bool
    publication_blocked: str | None
    source_bot_id: str | None
    draft_status: Literal["drafting", "ready", "needs_attention"]


class BotTemplatePage(BotOutput):
    items: list[BotTemplateView]
    next_before: str | None


class BotTemplateEdit(BotTemplateContent):
    revision: int = Field(ge=1)


class BotTemplateRename(BotInput):
    revision: int = Field(ge=1)
    name: str = Field(min_length=1, max_length=100)


class BotTemplateControl(BotInput):
    revision: int = Field(ge=1)
    action: Literal["share", "unshare", "delete"]
    acknowledge_content: bool = False


class BotTemplateChanged(BotOutput):
    id: str
    revision: int
    visibility: Literal["private", "organization", "deleted"]


class BotTemplateSaved(BotOutput):
    id: str
    message: str


class BotTemplateLinkCreate(BotInput):
    revision: int = Field(ge=1)
    acknowledge_public: bool = False


class BotTemplateLink(BotOutput):
    token: str
    author_name: str


class BotTemplateLinkRead(BotInput):
    token: str = Field(min_length=1, max_length=100000)


class BotTemplateSnapshot(BotOutput):
    version: Literal[1] = 1
    content: BotTemplateContent
    author_name: str = Field(max_length=512)
    created_at: str = Field(max_length=40)


class BotTemplateLinkCopy(BotCreate):
    token: str = Field(min_length=1, max_length=100000)
