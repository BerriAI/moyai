"""Expected bot-tool refusals cross durable operations as typed data."""

from collections.abc import Awaitable
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict


class BotToolRejection(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    status: Literal["rejected"] = "rejected"
    detail: str


async def bot_tool_result[T](operation: Awaitable[T], *, permission_detail: str) -> T | BotToolRejection:
    """Keep successes unchanged for replay; never hide infrastructure failures.

    Like CredentialTools.create_request, catch inside the activity. Temporal
    wraps escaping exceptions in ActivityError, beyond the SDK's retry handlers.
    The caller chooses ModelRetry for output tools or ToolFailed for functions.
    """
    try:
        return await operation
    except HTTPException as error:
        if not 400 <= error.status_code < 500:
            raise
        return BotToolRejection(detail=str(error.detail))
    except PermissionError:
        return BotToolRejection(detail=permission_detail)
