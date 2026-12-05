"""Supplementary application guarantees; live gateway/Modal proof is separate."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager

import httpx
from sqlalchemy import func, select

from moyai.api import create_app
from moyai.database import Database
from moyai.models import User
from moyai.security import Security
from moyai.settings import Settings


@asynccontextmanager
async def sign_in(runtime):
    client = httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(runtime, run_dispatcher=False)),
        base_url="http://testserver",
    )
    response = await client.post("/api/login", json={
        "username": "admin", "password": "test-password-12345",
    })
    assert response.status_code == 200
    client.headers["X-Moyai-CSRF"] = response.json()["csrf"]
    try:
        yield client
    finally:
        await client.aclose()


async def test_parallel_api_worker_bootstrap_has_one_key_and_administrator(tmp_path):
    configurations = [
        Settings(
            _env_file=None, data_dir=tmp_path, encryption_key="", database_url="",
            workspace_password="test-password-12345",
        ) for _ in range(2)
    ]
    keys = await asyncio.gather(*(
        asyncio.to_thread(lambda settings=settings: settings.master_key) for settings in configurations
    ))
    assert keys[0] == keys[1]
    databases = [Database(settings, Security(key)) for settings, key in zip(configurations, keys, strict=True)]
    try:
        await asyncio.gather(*(database.start() for database in databases))
        async with databases[0].sessions() as db:
            assert await db.scalar(select(func.count()).select_from(User)) == 1
    finally:
        await asyncio.gather(*(database.close() for database in databases))
