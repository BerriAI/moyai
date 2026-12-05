"""Bot administration boundaries. Live application proof is recorded separately."""


import pytest
from pydantic import ValidationError

from moyai.bot_contracts import (
    BotCreate,
    BotEdit,
    BotMemberEdit,
    BotPermissions,
)
from moyai.models import User


async def person(runtime, name="member", role="member"):
    async with runtime.database.sessions.begin() as db:
        user = User(username=name, display_name=name.title(), password="unused", role=role)
        db.add(user)
        await db.flush()
        return user


async def create(runtime, actor, key="one"):
    return await runtime.database.bots.create(actor, BotCreate(
        request_key=key, name="Release helper", description="Follow releases", instructions="Ask before publishing.",
    ))


def edit_body(settings, **changes):
    return BotEdit(
        revision=settings.bot.revision, name=settings.bot.name, description=settings.bot.description,
        avatar=settings.bot.avatar, instructions=settings.instructions,
    ).model_copy(update=changes)


def test_bot_contracts_reject_empty_names_unknown_fields_and_empty_permissions():
    with pytest.raises(ValidationError):
        BotCreate(request_key="one", name="  ")
    with pytest.raises(ValidationError):
        BotCreate(request_key="one", name="Helper", owner_id="another-user")
    with pytest.raises(ValidationError):
        BotMemberEdit(revision=1, username="member", permissions=BotPermissions())
