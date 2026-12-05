"""Canonical secret values stay encrypted; these are local protocol tests."""

import json
import os
from types import SimpleNamespace
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
import psycopg
import pytest
import pytest_asyncio
from app.user_roles import UserRoles
from fastapi import FastAPI, Response
from sqlalchemy.ext.asyncio import create_async_engine
from test_product_connections import bridge as canonical_connections

from moyai.product_history import ProductHistoryAdapter
from moyai.product_identity import ProductIdentityAdapter
from moyai.product_secrets import ProductSecrets

bridge = canonical_connections


@pytest_asyncio.fixture(params=["google", "okta"])
async def secrets_api(runtime, bridge, request):
    method = request.param
    profile = {"sub": "owner", "email": "owner@example.test", "domain": "example.test", "name": "Owner"}
    if method == "okta":
        bridge.settings.okta_issuer = "https://example.okta.com"
        bridge.settings.okta_client_id = "local-client"
        bridge.settings.okta_client_secret = "local-secret"
        bridge.settings.okta_allowed_domains = "example.test"
        bridge.settings.okta_admin_emails = "admin@example.test"
        profile["issuer"] = bridge.settings.okta_issuer
    user_id = bridge.store.oidc_identity(method, profile, link_info=(
        {"method": "google", "identity": {"sub": "owner", "email": "owner@example.test"}}
        if method == "okta" else None
    ))
    bridge.security.user_roles = UserRoles(bridge.store, bridge.settings)
    source = create_async_engine(f"sqlite+aiosqlite:///file:{bridge.store.path}?mode=ro&uri=true")
    identity = ProductIdentityAdapter(
        bridge.settings, source, native_engine=runtime.database.engine, allow_shared_identities=True,
    )
    product = SimpleNamespace(
        store_proxy=bridge.store, security=bridge.security, settings=bridge.settings, identity=identity,
        history=ProductHistoryAdapter(identity, source),
    )
    runtime.product = product
    service = ProductSecrets(runtime)
    app = FastAPI()
    app.include_router(service.routes())
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=bridge.settings.public_url,
    ) as client:
        response = Response()
        sid = bridge.security.new_session(response, identity=profile, method=method)
        cookie = response.headers["set-cookie"].split(";", 1)[0].split("=", 1)[1]
        client.cookies.set("workspace_session", cookie)
        client.headers.update({"Origin": bridge.settings.public_url, "X-CSRF-Token": bridge.security.csrf(sid)})
        yield SimpleNamespace(client=client, service=service, runtime=runtime, bridge=bridge,
                              identity=identity, user_id=user_id)
    runtime.product = None
    await source.dispose()


def secret(**overrides):
    return {
        "provider": "generic", "name": "example-service", "label": "Local test",
        "scope": "personal", "lifetime": "persistent", "format": "env",
        "client_id": "local-save-once",
        "value": json.dumps({"EXAMPLE_TOKEN": "synthetic-secret-value"}), **overrides,
    }


async def test_postgres_pool_one_secret_mutations_reuse_live_role_transaction(tmp_path):
    from app.db import Store, database
    from app.security import Security
    from test_product_identity import settings_for

    url = os.environ.get("MOYAI_TEST_POSTGRES")
    if not url:
        pytest.skip("Set a disposable local PostgreSQL URL.")
    assert urlsplit(url).hostname in {"127.0.0.1", "localhost", "::1"}
    schema = "moyai_secret_probe_" + uuid4().hex
    store = None
    engine = create_async_engine(
        "postgresql+asyncpg://" + url.split("://", 1)[1],
        connect_args={"server_settings": {"search_path": f'"{schema}",pg_catalog'}},
    )
    try:
        def setup():
            with psycopg.connect(url, autocommit=True) as connection:
                connection.execute(f'CREATE SCHEMA "{schema}"')
            return Store(tmp_path / "source", database_url=url, database_schema=schema,
                         database_initialize=True, database_pool_size=1)

        store = await database(setup)
        settings = settings_for(tmp_path)
        roles = await database(UserRoles, store, settings)
        security = Security(settings, roles)
        await database(store.execute,
                       "INSERT INTO users(id,kind,email,name,created_at,updated_at) VALUES(?,?,?,?,?,?)",
                       ("google:admin", "google", "admin@example.test", "Admin", "c", "u"))
        await database(store.execute, "CREATE TABLE moyai_users(id TEXT PRIMARY KEY,enabled BOOLEAN,auth_version INTEGER)")
        identity = ProductIdentityAdapter(settings, engine, native_engine=engine, schema=schema)
        runtime = SimpleNamespace(
            product=SimpleNamespace(store_proxy=store, security=security, settings=settings, identity=identity),
            settings=SimpleNamespace(postgres_url=url), database=SimpleNamespace(execution_schema=schema),
        )
        service = await database(ProductSecrets, runtime)
        app = FastAPI()
        app.include_router(service.routes())
        response = Response()
        sid = security.new_session(response, identity={
            "sub": "admin", "email": "admin@example.test", "domain": "example.test", "name": "Admin",
        })
        cookie = response.headers["set-cookie"].split(";", 1)[0].split("=", 1)[1]
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=settings.public_url) as client:
            client.cookies.set("workspace_session", cookie)
            client.headers.update({"Origin": settings.public_url, "X-CSRF-Token": security.csrf(sid)})
            created = await client.post("/api/credentials/secrets", json=secret(scope="organization"))
            assert created.status_code == 201, created.text
            saved = (await client.get("/api/credentials")).json()["secrets"][0]
            updated = await client.patch("/api/credentials/secrets/" + saved["id"],
                                         json={"revision": saved["revision"], "label": "Updated with one source slot"})
            assert updated.status_code == 200, updated.text
            assert (await client.delete("/api/credentials/secrets/" + saved["id"])).status_code == 200
    finally:
        await engine.dispose()
        if store is not None:
            await database(store.close)

        def cleanup():
            with psycopg.connect(url, autocommit=True) as connection:
                connection.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
        await database(cleanup)
