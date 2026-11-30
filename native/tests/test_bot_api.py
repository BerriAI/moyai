"""Authenticated HTTP bot admission; actual deployed-app proof is kept separately."""

import pytest
from test_application_boundaries import sign_in
from test_bots import create, person

from moyai.bot_contracts import BotControl, BotMemberEdit, BotPermissions


async def test_bot_conversation_and_input_use_existing_session_read_and_runtime_routes(runtime, actor):
    async with sign_in(runtime) as client:
        bot = (await client.post("/api/bots", json={"request_key": "api", "name": "API bot"})).json()["bot"]
        response = await client.post(f"/api/bots/{bot['id']}/conversation")
        assert response.status_code == 200, response.text
        session = response.json()
        assert session["surface"] == "bot" and session["owner_id"] == actor.id
        assert (await client.post(f"/api/bots/{bot['id']}/conversation")).json()["id"] == session["id"]
        input_body = {"prompt": "Bounded work", "request_key": "input"}
        response = await client.post(f"/api/bots/{bot['id']}/messages", json=input_body)
        assert response.status_code == 202, response.text
        turn = response.json()
        assert turn["actor_id"] == actor.id and turn["session_id"] == session["id"]
        assert (await client.post(f"/api/bots/{bot['id']}/messages", json=input_body)).json()["id"] == turn["id"]
        view = (await client.get(f"/api/sessions/{session['id']}")).json()
        assert view["session"]["can_manage"] is False
        assert view["bot"]["bot"]["id"] == bot["id"]
        assert view["bot"]["role"] == "coordinator" and view["bot"]["can_send"] is True
        assert (await client.patch(f"/api/sessions/{session['id']}", json={"title": "Bypass"})).status_code == 409
        assert (await client.post(f"/api/sessions/{session['id']}/messages", json={
            "prompt": "Bypass", "request_key": "ordinary",
        })).status_code == 409
        assert (await client.post(f"/api/bots/{bot['id']}/messages", json={
            **input_body, "connections": ["ambient"], "request_key": "ambient",
        })).status_code == 422
        await runtime.database.bots.control(actor, bot["id"], BotControl(revision=1, action="pause"))
        paused = (await client.get(f"/api/sessions/{session['id']}")).json()["bot"]
        assert paused["bot"]["state"] == "paused" and paused["can_send"] is False


@pytest.mark.parametrize("permission", ["configure", "share"])
async def test_management_permission_does_not_open_chat_or_submit_input(runtime, actor, permission):
    owner = await person(runtime, "owner")
    bot = (await create(runtime, owner)).bot
    await runtime.database.bots.set_member(owner, bot.id, BotMemberEdit(
        revision=1, username=actor.username,
        permissions=BotPermissions.model_validate({f"can_{permission}": True}),
    ))
    async with sign_in(runtime) as client:
        assert (await client.post(f"/api/bots/{bot.id}/conversation")).status_code == 403
        assert (await client.post(f"/api/bots/{bot.id}/messages", json={
            "prompt": "Read private history", "request_key": "denied",
        })).status_code == 403
