"""Exercise named chat permissions through authenticated clients and the real turn queue."""
import asyncio
import shutil
from pathlib import Path

import pytest
import pytest_asyncio
from fastapi import HTTPException, Request
from pydantic_ai import Conversation, ConversationTypeAdapter
from pydantic_ai.capabilities import LocalWorkspace
from scenarios import integration_model
from test_application_boundaries import sign_in
from test_file_preview import saved_file
from test_product_deployment import environment as deployment_environment
from test_product_deployment import isolated_postgres as postgres_fixture
from test_sidebar import member_client
from test_skill_invocations import save_skill

from moyai.live_stream import authorized_events
from moyai.models import ChatMembership, Connection, Turn, new_id
from moyai.runtime import Runtime
from moyai.settings import Settings
from moyai.stream_authority import authorize_stream_viewer

environment = deployment_environment
isolated_postgres = postgres_fixture


@pytest_asyncio.fixture
async def file_runtime(isolated_postgres, tmp_path):
    workspace = tmp_path / "computer"
    shutil.copytree(Path(__file__).parents[1] / "skills", workspace / "skills")
    runtime = Runtime(Settings(
        _env_file=None, data_dir=tmp_path / "data", database_url=isolated_postgres["MOYAI_DATABASE_URL"],
        default_model="test", workspace_password="test-password-12345",
        encryption_key=isolated_postgres["MOYAI_NATIVE_ENCRYPTION_KEY"],
    ))
    try:
        await runtime.start(models={"test": integration_model("shared_file")},
                            workspace=LocalWorkspace(workspace), skills_directory="skills")
        yield runtime
    finally:
        await runtime.close()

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
        await save_skill(runtime, actor.id, scope="shared", content="Shared procedure.")
        await save_skill(runtime, actor.id)
        skills = (await writer.get("/api/skills", params={"session_id": chat["id"]})).json()["skills"]
        assert any(item["reference"] == "shared:team" for item in skills)
        assert all(item["scope"] != "personal" for item in skills)
        for client, role in ((reader, "viewer"), (writer, "contributor")):
            assert (await client.get(path)).json()["session"]["chat_role"] == role
            assert (await client.get("/api/sessions/" + old["id"])).status_code == 404
            assert (await client.get(preview)).status_code == 200
            assert (await client.get("/api/files/" + artifact.id)).content == b"Preview content."
            assert (await client.get(path + "/workspace")).json()["files"][0]["id"] == artifact.id
            assert (await client.post(path + "/stop")).status_code == 403
            assert (await client.put(path + "/sharing", json={"user_id": bob.id, "role": "contributor", "revision": 1})).status_code == 403
            listed = (await client.get("/api/history/sessions")).json()["sessions"]
            row, = [s for s in listed if s["id"] == chat["id"]]
            assert row["visibility"] == "restricted"
            assert row["capabilities"]["continue"] is (role == "contributor")
            assert not row["capabilities"]["rename"]
        body = {"prompt": "Review the file", "request_key": "review-file"}
        assert (await reader.post(path + "/messages", json=body)).status_code == 403
        queued = await writer.post(path + "/messages", json=body)
        assert queued.status_code == 202
        turn_path = "/api/turns/" + queued.json()["id"]
        assert (await owner.delete(turn_path)).status_code == 404
        assert (await reader.post(path + "/answers", json={"turn_id": queued.json()["id"], "request_key": "answer"})).status_code == 403
        assert (await writer.patch(turn_path, json={"prompt": "Review the draft file"})).status_code == 200
        assert (await writer.delete(turn_path)).status_code == 200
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


@pytest.mark.parametrize("runtime", ["steer"], indirect=True)
async def test_revoking_running_contributor_stops_the_next_file_write(runtime, model_gates):
    from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
    from temporalio.testing import WorkflowEnvironment
    from test_delegation_temporal import dispatching

    from moyai.storage import encrypted_converter
    from moyai.worker import make_worker

    before_tool_call, release_model = model_gates
    async with sign_in(runtime) as owner, member_client(runtime) as (writer, alice):
        chat = (await owner.post("/api/sessions", json={"visibility": "restricted"})).json()
        path = "/api/sessions/" + chat["id"]
        await grant(owner, path, alice, "contributor")
        response = await writer.post(path + "/messages", json={"prompt": "Write a file", "request_key": "write"})
        assert response.status_code == 202
        converter = encrypted_converter(runtime.security, runtime.objects)
        async with await WorkflowEnvironment.start_local(plugins=[PydanticAIPlugin()], data_converter=converter) as env:
            runtime.client = env.client
            async with make_worker(runtime), dispatching(runtime):
                try:
                    await asyncio.wait_for(before_tool_call.wait(), 60)
                    await grant(owner, path, alice, None, 1)
                finally:
                    release_model.set()
                async with asyncio.timeout(60):
                    owner_account = await runtime.database.user(chat["owner_id"])
                    while (await runtime.database.session(owner_account, chat["id"])).active_turn:
                        await asyncio.sleep(.1)
        assert not (runtime.settings.data_dir.parent / "computer" / "forbidden-old.txt").exists()
        assert (await writer.get(path)).status_code == 404
        async with runtime.database.sessions() as db:
            assert (await db.get(Turn, response.json()["id"])).status == "stopped"


async def test_restricted_chat_continues_a_file_across_workers(file_runtime):
    from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
    from temporalio.testing import WorkflowEnvironment

    from moyai.storage import encrypted_converter
    from moyai.worker import dispatch_once, make_worker
    from moyai.workflow import TurnWorkflow

    runtime = file_runtime
    async with (sign_in(runtime) as owner, member_client(runtime) as (writer, alice),
                member_client(runtime) as (reader, bob), member_client(runtime) as (outsider, _)):
        chat = (await owner.post("/api/sessions", json={"visibility": "restricted"})).json()
        path = "/api/sessions/" + chat["id"]
        await grant(owner, path, alice, "contributor")
        await grant(owner, path, bob, "viewer")
        async with runtime.database.sessions.begin() as db:
            personal = Connection(id=new_id(), owner_id=chat["owner_id"], kind="github", name="Personal",
                                  credential=runtime.security.seal("test-only"))
            db.add(personal)
        for client in (owner, writer):
            denied = await client.post(path + "/messages", json={
                "prompt": "Use the personal account", "request_key": "personal", "connections": [personal.id],
            })
            assert denied.status_code == 403
        ids = []
        for client, prompt in ((writer, "Create the initial draft"), (owner, "Finish the existing draft")):
            body = {"prompt": prompt, "request_key": "same-request"}
            response = await client.post(path + "/messages", json=body)
            assert response.status_code == 202
            turn_id = response.json()["id"]
            assert (await client.post(path + "/messages", json=body)).json()["id"] == turn_id
            ids.append(turn_id)
        assert len(set(ids)) == 2
        converter = encrypted_converter(runtime.security, runtime.objects)
        async with await WorkflowEnvironment.start_local(plugins=[PydanticAIPlugin()], data_converter=converter) as env:
            runtime.client = env.client
            seen_files = set()
            for turn_id, expected in zip(ids, [b"Draft from contributor\n", b"Reviewed draft\n"], strict=True):
                # Replace the worker between the two already-persisted requests.
                async with make_worker(runtime):
                    assert await dispatch_once(runtime) == 1
                    handle = env.client.get_workflow_handle_for(TurnWorkflow.run, "moyai-turn-" + turn_id)
                    result = await asyncio.wait_for(handle.result(), 90)
                    assert result["status"] == "completed"
                files = (await reader.get(path + "/files")).json()
                artifact, = [f for f in files if f["id"] not in seen_files]
                seen_files.add(artifact["id"])
                assert artifact["name"] == "draft.txt"
                url = "/api/files/" + artifact["id"]
                assert (await reader.get(url)).content == expected
                assert (await outsider.get(url)).status_code == 404
        assert len((await owner.get(path)).json()["turns"]) == 2
        messages = (await reader.get(path + "/messages")).json()
        assert [(m["author_id"], m["content"]) for m in messages if m["role"] == "user"] == [
            (alice.id, "Create the initial draft"), (chat["owner_id"], "Finish the existing draft"),
        ]
        assert [m["content"] for m in messages if m["role"] == "assistant"] == ["Draft saved.", "Review saved."]


async def test_contributor_turn_keeps_and_loses_workspace_authority(runtime):
    from moyai.workspace_recovery import locked_scope

    async with sign_in(runtime) as owner, member_client(runtime) as (writer, alice):
        chat = (await owner.post("/api/sessions", json={"visibility": "restricted"})).json()
        path = "/api/sessions/" + chat["id"]
        await grant(owner, path, alice, "contributor")
        response = await writer.post(path + "/messages", json={"prompt": "Write a file", "request_key": "write"})
        assert response.status_code == 202
        claimed = await runtime.database.claim_next()
        run = await runtime.admission.prepare(claimed.id)
        async with runtime.database.sessions.begin() as db:
            status = (await db.get(Turn, claimed.id)).status
            session, turn = await locked_scope(runtime.database, db, run.scope, status=status)
            assert session.id == chat["id"] and turn.actor_id == alice.id
        async with runtime.database.sessions.begin() as db:
            member = await db.get(ChatMembership, (chat["id"], alice.id))
            member.revision += 1
        async with runtime.database.sessions.begin() as db:
            with pytest.raises(PermissionError):
                await locked_scope(runtime.database, db, run.scope, status=status)
