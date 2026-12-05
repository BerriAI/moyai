"""Supplementary application guarantees; live gateway/Modal proof is separate."""

from __future__ import annotations

from contextlib import asynccontextmanager

import httpx

from moyai.api import create_app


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
