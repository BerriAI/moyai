"""OAuth protocol substitutions supplement real-app/provider consent verification."""

from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest_asyncio
from app.connectors import Connectors
from app.db import Store
from app.security import Security as ProductSecurity
from test_product_identity import settings_for

from moyai import personal_oauth
from moyai.api import create_app
from moyai.product_connections import ProductConnections


@pytest_asyncio.fixture
async def oauth(runtime, monkeypatch, tmp_path):
    runtime.settings.public_url = "https://moyai.test"
    exchanges = []
    settings = settings_for(tmp_path, public_url="https://moyai.test", linear_client_id="moyai-client",
                            linear_client_secret="shared-app-secret", notion_client_id="notion-client",
                            notion_client_secret="shared-notion-secret", github_oauth_client_id="personal-github",
                            github_oauth_client_secret="personal-github-secret")
    store = Store(settings.data_dir, settings.agent_model)
    service = ProductConnections(SimpleNamespace(store_proxy=store, security=ProductSecurity(settings), settings=settings), runtime.database)
    service.connectors.github.save_app({"client_id": "github-client", "client_secret": "shared-github-secret"})

    async def request(self, method, url, **kwargs):
        if "token" in url or "access_token" in url:
            return {"access_token": "private-provider-token", "refresh_token": "private-refresh-token",
                    "expires_in": 3600, "scope": "repo,read:org"}
        if "linear" in url:
            return {"data": {"viewer": {"organization": {"name": "Test workspace"}}}}
        return {"bot": {"workspace_name": "Test workspace"}}

    async def github_request(self, method, path, **kwargs):
        assert path == "/user"
        return {"id": 1, "login": "test-user"}

    from app.github import GitHub
    monkeypatch.setattr(Connectors, "request", request)
    monkeypatch.setattr(GitHub, "request", github_request)
    real_exchange = personal_oauth.exchange

    async def exchange(service, provider, identity, **kwargs):
        exchanges.append((provider, identity, kwargs))
        return await real_exchange(service, provider, identity, **kwargs)

    monkeypatch.setattr(personal_oauth, "exchange", exchange)
    app = create_app(runtime, run_dispatcher=False)
    # The full canonical service is reused; this fixture substitutes provider I/O
    # and login only. Existing-product deployment proof is recorded separately.
    runtime.product_connections = service
    runtime.database.product_connections = service
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://moyai.test") as client:
        response = await client.post("/api/login", json={"username": "admin", "password": "test-password-12345"})
        assert response.status_code == 200
        client.headers["X-Moyai-CSRF"] = response.json()["csrf"]
        yield client, exchanges
    store.close()


async def begin(client, provider="linear"):
    response = await client.post(f"/api/personal-connections/{provider}/oauth")
    assert response.status_code == 200, response.text
    return parse_qs(urlsplit(response.json()["url"]).query)


async def finish(client, params, provider="linear", **extra):
    return await client.get(f"/oauth/personal/{provider}/complete", params={
        "state": params["state"][0], "code": "approved-code", **extra,
    })
