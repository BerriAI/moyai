from __future__ import annotations

import asyncio
import gc
import os
import shutil
from functools import wraps
from pathlib import Path

import product_database_fixtures as database_fixtures
import product_runtime_fixtures as runtime_fixtures
import pytest
import pytest_asyncio
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.messages import ModelResponse, TextPart
from pydantic_ai.models.function import FunctionModel
from sqlalchemy import select
from temporalio.worker import Replayer, Worker

from moyai.contracts import NewMessage, NewSession
from moyai.models import User
from moyai.runtime import Runtime
from moyai.settings import Settings

prepared_product_database = database_fixtures.prepared_product_database
product_database_template = database_fixtures.product_database_template
product_runtime_template = runtime_fixtures.product_runtime_template
product_runtime = runtime_fixtures.product_runtime
product_actor = runtime_fixtures.product_actor


@pytest.fixture(autouse=True)
def collect_temporal_cycles(monkeypatch):
    collected = False

    def before_temporal(init):
        @wraps(init)
        def initialize(*args, **kwargs):
            nonlocal collected
            if not collected:
                # Pay for earlier tests' cycles before a worker/replayer starts
                # its two-second watchdog. Ordinary tests need no full-heap scan.
                gc.collect()
                collected = True
            return init(*args, **kwargs)
        return initialize

    for temporal_class in (Worker, Replayer):
        monkeypatch.setattr(temporal_class, "__init__", before_temporal(temporal_class.__init__))


@pytest_asyncio.fixture
async def model_gates():
    return asyncio.Event(), asyncio.Event()


@pytest_asyncio.fixture
async def runtime(tmp_path, request, model_gates):
    workspace = tmp_path / "computer"
    workspace.mkdir()
    shutil.copytree(Path(__file__).parents[1] / "skills", workspace / "skills")
    settings = Settings(
        _env_file=None, data_dir=tmp_path / "data",
        workspace_password="test-password-12345", default_model="test",
        database_url="", encryption_key="",
    )
    runtime = Runtime(settings)
    async def stream(messages, info):
        yield "Task "
        yield "completed."

    model = FunctionModel(
        lambda messages, info: ModelResponse(parts=[TextPart("Task completed.")]),
        stream_function=stream,
    )
    if hasattr(request, "param"):
        from scenarios import integration_model
        model = integration_model(request.param, gates=model_gates)
    await runtime.start(
        models={"test": model}, workspace=LocalWorkspace(workspace), skills_directory="skills"
    )
    yield runtime
    await runtime.close()


@pytest_asyncio.fixture
async def actor(runtime):
    async with runtime.database.sessions() as db:
        return await db.scalar(select(User).where(User.username == "admin"))


@pytest_asyncio.fixture
async def active(runtime, actor):
    session = await runtime.database.create_session(actor, NewSession(visibility="private"))
    turn = await runtime.admission.submit(
        actor, session.id, NewMessage(prompt="Perform the task.", request_key="request-one")
    )
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(turn.id)
    return session, turn, prepared


if os.environ.get("MOYAI_TEST_RUNTIME") == "product":
    # Run the shared fixtures on the product's single-process runtime instead of the single-container one.
    @pytest_asyncio.fixture(name="runtime")
    async def runtime_on_product(product_runtime):
        yield product_runtime

    @pytest_asyncio.fixture(name="actor")
    async def actor_on_product(product_actor):
        return product_actor
