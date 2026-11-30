"""Unified history must preserve the separate bot audience and navigation."""

import pytest
from fastapi import HTTPException
from test_bot_child_inputs import child_session
from test_bot_execution import share
from test_bots import create, person

from moyai.bot_contracts import BotMemberEdit, BotMemberRemove, BotPermissions
from moyai.contracts import NewSession
from moyai.product_routes import ProductReadService, Reader


async def test_explicit_shared_bot_details_use_bot_acl_without_entering_ordinary_history(runtime, actor):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    parent, _, child_id, _, _ = await child_session(runtime, actor, bot.id)
    ordinary = await runtime.database.create_session(actor, NewSession(title="Personal work", visibility="private"))
    service = ProductReadService(runtime)
    for user in (actor, member):
        reader = Reader(user)
        for session_id in (parent.session_id, child_id):
            row = (await service.detail(reader, session_id, "native"))["session"]
            assert row["id"] == session_id and row["source"] == "native"
            assert row["can_manage"] is False
            assert row["capabilities"] == {"read": True, "continue": False, "rename": False, "move": False, "pin": False}
        listed = await service.listing(reader, source="native")
        assert {row["id"] for row in listed["sessions"]} == ({ordinary.id} if user == actor else set())
        assert (await service.native_search(reader, "Release helper", limit=20, offset=0))["sessions"] == []
    await runtime.database.bots.remove_member(actor, bot.id, BotMemberRemove(revision=2, user_id=member.id))
    with pytest.raises(HTTPException) as denied:
        await service.detail(Reader(member), child_id, "native")
    assert denied.value.status_code == 404


@pytest.mark.parametrize("permission", ["configure", "share"])
async def test_configuration_and_sharing_never_confer_history_access(runtime, actor, permission):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
        revision=1, username=member.username,
        permissions=BotPermissions.model_validate({f"can_{permission}": True}),
    ))
    session = await runtime.database.bot_execution.open(actor, bot.id)
    service = ProductReadService(runtime)
    with pytest.raises(HTTPException) as denied:
        await service.detail(Reader(member), session.id, "native")
    assert denied.value.status_code == 403
    assert (await service.listing(Reader(member), source="native"))["sessions"] == []
