"""The whole product in one process, on a PostgreSQL database copied from a migrated template."""

from __future__ import annotations

import asyncio
import functools
import os
import shutil
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

import asyncpg
import psycopg
import pytest_asyncio
from cryptography.fernet import Fernet
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.messages import ModelResponse, TextPart
from pydantic_ai.models.function import FunctionModel

from moyai.models import User
from moyai.product_config import NATIVE_KEY_FORMAT, NATIVE_OBJECT_FORMAT, load_product_config
from moyai.runtime import Runtime
from moyai.security import password_hash
from moyai.settings import Settings
from moyai.storage import ObjectStore

ADMIN = "account:admin"
PASSWORD = "test-password-12345"
# One key per test process: the template's receipts and every copy must agree on it.
KEYS = {"ENCRYPTION_KEY": Fernet.generate_key().decode()}


def environment(database_url: str, data_dir: Path) -> dict[str, str]:
    return {
        "MOYAI_CORE": "pydantic", "MOYAI_PRODUCT_MODE": "existing", "MOYAI_RUNTIME_ROLE": "standalone",
        "MOYAI_PRODUCT_LOCAL_REHEARSAL": "true", "MOYAI_SEPARATE_BROKER": "false", "MOYAI_COORDINATOR_HANDOFF": "false",
        "MOYAI_DATABASE_URL": database_url, "MOYAI_DATABASE_SCHEMA": "moyai", "MOYAI_NATIVE_SCHEMA": "moyai_native",
        "MOYAI_SCHEMA_MODE": "verify", "MOYAI_DATABASE_INITIALIZE": "false", "TEMPORAL_ENABLED": "true",
        "SESSION_SECRET": "synthetic-original-session-secret", **KEYS,
        "MOYAI_NATIVE_ENCRYPTION_KEY": "synthetic-native-key-with-at-least-32-characters",
        "MOYAI_NATIVE_KEY_FORMAT": NATIVE_KEY_FORMAT, "MOYAI_NATIVE_OBJECT_FORMAT": NATIVE_OBJECT_FORMAT,
        "MOYAI_NATIVE_OBJECT_PREFIX": "pydantic-v1", "OBJECT_STORAGE_PREFIX": "moyai",
        "OBJECT_STORAGE_BUCKET": "synthetic-bucket", "OBJECT_STORAGE_ENDPOINT": "http://127.0.0.1:9000",
        "OBJECT_STORAGE_ACCESS_KEY_ID": "synthetic-key-id", "OBJECT_STORAGE_SECRET_ACCESS_KEY": "synthetic-secret",
        "TEMPORAL_ADDRESS": "127.0.0.1:7233", "TEMPORAL_NAMESPACE": "isolated", "TEMPORAL_TLS": "false",
        "TEMPORAL_TASK_QUEUE": "existing-sessions-v1", "MOYAI_NATIVE_TASK_QUEUE": "isolated-pydantic-v1",
        "MOYAI_PUBLIC_URL": "http://127.0.0.1:8796",
        "LITELLM_API_BASE": "http://127.0.0.1:8000/v1", "LITELLM_API_KEY": "synthetic-gateway", "AGENT_MODEL": "test",
        "WORKSPACE_PASSWORD": PASSWORD, "DATA_DIR": str(data_dir),
    }


@functools.cache
def _encoded_password() -> str:
    return password_hash(PASSWORD)


def _url(name: str) -> str:
    base = urlsplit(os.environ["MOYAI_TEST_POSTGRES"])
    assert base.hostname in {"localhost", "127.0.0.1", "::1"}
    return urlunsplit(base._replace(path="/" + name))


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def product_runtime_template(tmp_path_factory):
    """Both schemas migrated once per test process, plus one administrator with a username and password."""
    from app.schema_migrations import migrate

    from moyai.product_start import prepare_native_schema

    name = "moyai_runtime_template_" + uuid4().hex
    admin = await asyncpg.connect(os.environ["MOYAI_TEST_POSTGRES"])
    try:
        await admin.execute(f'CREATE DATABASE "{name}" ENCODING \'UTF8\' TEMPLATE template0')
        config = load_product_config(environment(_url(name), tmp_path_factory.mktemp("runtime-template")))
        with psycopg.connect(config.database_url, autocommit=True) as db:
            db.execute("CREATE SCHEMA moyai")
        await asyncio.to_thread(migrate, config.legacy_settings().model_copy(update={"moyai_database_initialize": True}))
        await prepare_native_schema(config, apply=True)
        with psycopg.connect(config.database_url, autocommit=True) as db:
            db.execute(
                "INSERT INTO moyai.users(id,kind,email,name,created_at,updated_at) VALUES(%s,'account','','admin','c','u')",
                (ADMIN,),
            )
            db.execute(
                "INSERT INTO moyai.account_roles(user_id,role,revision,updated_by,updated_at) VALUES(%s,'admin',1,'test','u')",
                (ADMIN,),
            )
        await admin.execute(f'ALTER DATABASE "{name}" ALLOW_CONNECTIONS false')
        yield name
    finally:
        await admin.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        await admin.close()


class _LocalObjects(ObjectStore):
    """Tests keep objects in the test's own directory, as the storage tests themselves do."""

    def __init__(self, settings: Settings, security):
        super().__init__(settings.model_copy(update={"artifact_bucket": ""}), security)


@pytest_asyncio.fixture
async def product_runtime(tmp_path, request, model_gates, product_runtime_template, monkeypatch):
    name = "moyai_runtime_" + uuid4().hex
    admin = await asyncpg.connect(os.environ["MOYAI_TEST_POSTGRES"])
    try:
        await admin.execute(f'CREATE DATABASE "{name}" TEMPLATE "{product_runtime_template}"')
        workspace = tmp_path / "computer"
        workspace.mkdir()
        shutil.copytree(Path(__file__).parents[1] / "skills", workspace / "skills")
        monkeypatch.setattr("moyai.runtime.ObjectStore", _LocalObjects)
        # Tests find the computer beside the runtime's own data directory, which the product nests one level down.
        config = load_product_config(environment(_url(name), tmp_path))
        runtime = Runtime(Settings(_env_file=None), product_config=config)

        async def stream(messages, info):
            yield "Task "
            yield "completed."

        model = FunctionModel(
            lambda messages, info: ModelResponse(parts=[TextPart("Task completed.")]), stream_function=stream,
        )
        if hasattr(request, "param"):
            from scenarios import integration_model
            model = integration_model(request.param, gates=model_gates)
        try:
            await runtime.start(models={"test": model}, workspace=LocalWorkspace(workspace), skills_directory="skills")
            await _administrator(runtime)
            yield runtime
        finally:
            await runtime.close()
    finally:
        await admin.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        await admin.close()


async def _administrator(runtime: Runtime) -> User:
    """The administrator as a request sees them: mirrored for this core, carrying their product grant,
    and able to sign in as `admin` with the test password."""
    principal = await runtime.product_identity.current(ADMIN)
    async with runtime.database.sessions.begin() as db:
        user = await runtime.product_identity.project_native_user(db, principal)
        user.password = _encoded_password()
        return user


@pytest_asyncio.fixture
async def product_actor(product_runtime) -> User:
    return await _administrator(product_runtime)
