"""Exercise named chat permissions through authenticated clients and the real turn queue."""
import asyncio
import shutil
from pathlib import Path

import pytest_asyncio
from pydantic_ai.capabilities import LocalWorkspace
from scenarios import integration_model
from test_application_boundaries import sign_in
from test_product_deployment import environment as deployment_environment
from test_product_deployment import isolated_postgres as postgres_fixture
from test_sidebar import member_client

from moyai.models import Connection, new_id
from moyai.runtime import Runtime
from moyai.settings import Settings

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
