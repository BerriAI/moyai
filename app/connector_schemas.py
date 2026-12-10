"""Finite native app inputs. No caller-controlled URLs, methods or credentials."""
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field


class Args(BaseModel):
    model_config = ConfigDict(extra="forbid")


SlackChannelID = Annotated[str, Field(pattern=r"^[CDG][A-Z0-9]{7,30}$")]
SlackTS = Annotated[str, Field(pattern=r"^\d{10,16}\.\d{1,9}$")]


class CursorPage(Args):
    cursor: str = ''
    page_size: int = Field(default=50, ge=1, le=100, description="Provider page size, not a total result limit. Follow the returned continuation.")


class SlackMessage(Args):
    channel: SlackChannelID
    ts: SlackTS


class SlackReply(Args):
    channel: SlackChannelID
    thread_ts: SlackTS = Field(description="Exact root message timestamp in this conversation, not a reply timestamp.")
    text: str = Field(min_length=1)


class SlackEdit(SlackMessage):
    text: str = Field(min_length=1, max_length=39000, description="Replacement body, prefixed with the active requester's name. One message only.")


class SlackReaction(SlackMessage):
    name: str = Field(pattern=r'^[a-z0-9_+-]+(?:::skin-tone-[2-6])?$', max_length=100)
    action: Literal['add', 'remove']
