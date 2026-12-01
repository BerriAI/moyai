"""Exercise named chat permissions through authenticated clients and the real turn queue."""
import asyncio

import pytest
from fastapi import HTTPException, Request
from pydantic_ai import Conversation, ConversationTypeAdapter
from test_application_boundaries import sign_in
from test_file_preview import saved_file
from test_sidebar import member_client

from moyai.live_stream import authorized_events
from moyai.models import Turn
from moyai.stream_authority import authorize_stream_viewer


async def grant(client, path, user, role, revision=0):
    response = await client.put(path + "/sharing", json={"user_id": user.id, "role": role, "revision": revision})
    assert response.status_code == 200, response.text
    return response.json()


async def test_membership_reads_writes_files_and_live_revocation(runtime, actor):
    async with (sign_in(runtime) as owner, member_client(runtime) as (reader, bob),
                member_client(runtime) as (writer, alice), member_client(runtime) as (outsider, _)):
        old = (await owner.post("/api/sessions", json={"visibility": "private"})).json()
        chat = (await owner.post("/api/sessions", json={"visibility": "restricted"})).json()
        assert chat["visibility"] == "restricted" and chat["surface"] == "web"
        path = "/api/sessions/" + chat["id"]
        session = await runtime.database.session(actor, chat["id"])
        _, artifact, preview = await saved_file(runtime, actor, session=session)
        assert (await owner.get("/api/sessions/" + old["id"] + "/sharing")).status_code == 409
        assert (await outsider.get(path)).status_code == 404
        assert (await outsider.get(preview)).status_code == 404
        found = (await owner.get(path + "/sharing/people", params={"q": bob.username})).json()
        assert [user["id"] for user in found] == [bob.id]
        await grant(owner, path, alice, "contributor")
        await grant(owner, path, bob, "viewer")
        for client, role in ((reader, "viewer"), (writer, "contributor")):
            assert (await client.get(path)).json()["session"]["chat_role"] == role
            assert (await client.get("/api/sessions/" + old["id"])).status_code == 404
            assert (await client.get(preview)).status_code == 200
            assert (await client.get("/api/files/" + artifact.id)).content == b"Preview content."
            assert (await client.get(path + "/workspace")).json()["files"][0]["id"] == artifact.id
            assert (await client.post(path + "/stop")).status_code == 403
            assert (await client.put(path + "/sharing", json={"user_id": bob.id, "role": "contributor", "revision": 1})).status_code == 403
        body = {"prompt": "Review the file", "request_key": "review-file"}
        assert (await reader.post(path + "/messages", json=body)).status_code == 403
        assert (await writer.post(path + "/messages", json=body)).status_code == 202
        assert (await reader.get(path + "/messages")).json()[-1]["author_id"] == alice.id
        assert chat["id"] in {row["id"] for row in (await reader.get("/api/sessions")).json()}
        assert chat["id"] not in {row["id"] for row in (await outsider.get("/api/sessions")).json()}

        async def frames():
            yield "first"
            yield "second"

        async def connected():
            return False

        def authorize():
            return authorize_stream_viewer(runtime.database, None, Request({"type": "http"}), bob, chat["id"])

        delivery = authorized_events(frames(), authorize, connected)
        assert await anext(delivery) == "first"
        await grant(owner, path, bob, None, 1)
        assert "access_revoked" in await anext(delivery)
        await delivery.aclose()
        for url in (path, path + "/messages", path + "/workspace", preview, "/api/files/" + artifact.id):
            assert (await reader.get(url)).status_code == 404
        assert (await owner.get(path)).status_code == 200


async def test_concurrent_attribution_retry_and_revoked_worker_authority(runtime):
    async with (sign_in(runtime) as owner, member_client(runtime) as (first, alice),
                member_client(runtime) as (second, bob)):
        chat = (await owner.post("/api/sessions", json={"visibility": "restricted"})).json()
        path = "/api/sessions/" + chat["id"]
        await grant(owner, path, alice, "contributor")
        await grant(owner, path, bob, "contributor")
        inputs = [(first, alice, {"prompt": "First participant", "request_key": "shared-request"}),
                  (second, bob, {"prompt": "Second participant", "request_key": "shared-request"})]

        async def send(client, body):
            response = await client.post(path + "/messages", json=body)
            assert response.status_code == 202, response.text
            return response.json()["id"]

        ids = await asyncio.gather(*(send(client, body) for client, _, body in inputs))
        assert len(set(ids)) == 2
        assert await asyncio.gather(*(send(client, body) for client, _, body in inputs)) == ids
        claimed = await runtime.database.claim_next()
        assert claimed.id in ids and await runtime.database.claim_next() is None
        first_run = await runtime.admission.prepare(claimed.id)
        assert first_run.scope.payer_id == claimed.actor_id and first_run.scope.authority.visibility == "shared"
        await runtime.database.save_result(
            first_run.scope, conversation=ConversationTypeAdapter.dump_json(Conversation(
                conversation_id=first_run.scope.conversation_id,
            )).decode(), output="Settled result for the next participant.", workspace=None, usage={"requests": 1},
        )
        await runtime.database.settle(claimed.id)
        next_turn = await runtime.database.claim_next()
        assert {claimed.id, next_turn.id} == set(ids)
        second_run = await runtime.admission.prepare(next_turn.id)
        assert first_run.scope.workspace_key == second_run.scope.workspace_key
        assert next_turn.actor_id != claimed.actor_id and second_run.scope.payer_id == next_turn.actor_id
        assert "Settled result for the next participant." in second_run.conversation
        client, user, _ = next(item for item in inputs if item[1].id == next_turn.actor_id)
        queued = await send(client, {"prompt": "Later", "request_key": "later-input"})
        await grant(owner, path, user, "viewer", 1)
        assert (await client.post(path + "/messages", json={"prompt": "More", "request_key": "after-change"})).status_code == 403
        await grant(owner, path, user, None, 2)
        stale = await owner.put(path + "/sharing", json={"user_id": user.id, "revision": 0, "role": "contributor"})
        assert stale.status_code == 409
        found = (await owner.get(path + "/sharing/people", params={"q": user.username})).json()
        await grant(owner, path, user, "contributor", found[0]["revision"])
        with pytest.raises((HTTPException, PermissionError)):
            await runtime.database.authorize_scope(second_run.scope)
        assert not await runtime.database.save_result(
            second_run.scope, conversation=ConversationTypeAdapter.dump_json(Conversation(
                conversation_id=second_run.scope.conversation_id,
            )).decode(), output="Late result", workspace=None, usage={"requests": 1},
        )
        async with runtime.database.sessions() as db:
            assert (await db.get(Turn, queued)).status == "stopped"
        assert "Late result" not in (await owner.get(path + "/messages")).text
