"""Exercise named chat permissions through authenticated clients and the real turn queue."""
import shutil
from pathlib import Path

import pytest_asyncio
from pydantic_ai.capabilities import LocalWorkspace
from scenarios import integration_model
from test_product_deployment import environment as deployment_environment
from test_product_deployment import isolated_postgres as postgres_fixture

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
