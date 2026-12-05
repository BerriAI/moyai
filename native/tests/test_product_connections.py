"""Canonical local stores and native toolsets; no real OAuth/provider calls."""

import json
from types import SimpleNamespace

import pytest
from app.db import Store
from app.security import Security
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from test_product_identity import settings_for

from moyai.contracts import RunScope
from moyai.models import Base, Connection, User, new_id
from moyai.oauth_models import OAuthCredential
from moyai.product_connections import ProductConnections


@pytest.fixture
def bridge(tmp_path, runtime):
    settings = settings_for(tmp_path)
    store = Store(settings.data_dir, settings.agent_model)
    security = Security(settings)
    with store.connect() as db:
        db.execute(
            "INSERT INTO users(id,kind,email,name,created_at,updated_at) VALUES(?,?,?,?,?,?)",
            ("google:owner", "google", "owner@example.test", "Owner", "2026-10-15", "2026-10-15"),
        )

    async def authorize(scope):
        assert scope.actor_id == "google:owner"
        return await service.resolve_grants(
            scope.actor_id, [g.id for g in scope.grants],
            shared_session=scope.authority.visibility == "shared", surface=scope.authority.surface,
        )

    service = ProductConnections(
        SimpleNamespace(store_proxy=store, security=security, settings=settings),
        SimpleNamespace(
            authorize_scope=authorize, sessions=runtime.database.sessions,
            native_grants=runtime.database.native_grants,
        ),
    )
    yield service
    store.close()


def save(service, provider, **extra):
    service.connectors.save(provider, {"access_token": "synthetic-token", "kind": "personal", **extra}, provider)


async def scope_for(bridge, kind):
    grants = await bridge.resolve_grants("google:owner", [kind])
    return RunScope("native-session", "native-turn", "google:owner", "test", grants)


@pytest.fixture
async def mixed_connections(bridge, runtime):
    """Put canonical and native rows on one SQL connection, as product admission does."""
    engine = create_async_engine(f"sqlite+aiosqlite:///{bridge.store.path}")
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    async with engine.begin() as connection:
        await connection.run_sync(lambda sync: Base.metadata.create_all(
            sync, tables=[User.__table__, Connection.__table__, OAuthCredential.__table__],
        ))
    async with sessions.begin() as db:
        db.add(User(
            id="google:owner", username="owner", display_name="Owner", password="unused", role="admin",
        ))
    bridge.database.sessions = sessions
    bridge.product.identity = SimpleNamespace(schema=None)
    save(bridge, "linear")
    try:
        yield bridge
    finally:
        await engine.dispose()


def native_mcp(runtime, **changes):
    return Connection(
        id=new_id(), owner_id="google:owner", kind="mcp", name="Synthetic MCP",
        credential=runtime.security.seal("synthetic-mcp-token"),
        policy=json.dumps({"mcp": {"url": "https://mcp.example.test/mcp", "transport": "streamable_http"}}),
        **changes,
    )


def github_accounts(bridge, count=16):
    credentials = {
        "kind": "github_app", "installation_id": 1, "account_id": 1,
        "repository_ids": list(range(1, count + 1)),
    }
    bridge.connectors.save("github", credentials, "Selected repositories")
    bridge.connectors.github.save_app({"id": 1})
    return credentials


def gitlab_accounts(bridge, *, origin="https://gitlab.com", ids=(7, 8)):
    save(bridge, "gitlab", base_url=origin, repository_ids=list(ids),
         repositories=[{"id": identity, "full_name": f"group/subgroup/project-{identity}"} for identity in ids])


@pytest.mark.parametrize("origin", [
    "http://gitlab.com", "http://localhost:58990", "http://127.0.0.1.evil.test:58990",
    "https://user:token@gitlab.com", "https://gitlab.com/api/v4",
    "https://gitlab.com?token=private", "https://gitlab.com/#fragment", "https://gitlab.com\\@evil.test",
])
def test_gitlab_setup_rejects_unsafe_origins_without_including_secret(origin):
    from pydantic import ValidationError

    from moyai.product_connections import GitLabProjectDiscovery

    with pytest.raises(ValidationError):
        GitLabProjectDiscovery(token="synthetic-token", base_url=origin)


@pytest.mark.parametrize("origin,normalized", [
    ("https://GITLAB.com:443/", "https://gitlab.com"),
    ("https://gitlab.example.test:8443", "https://gitlab.example.test:8443"),
    ("http://127.0.0.1:58990", "http://127.0.0.1:58990"),
    ("http://[::1]:58990/", "http://[::1]:58990"),
])
def test_gitlab_setup_accepts_https_and_explicit_literal_loopback(origin, normalized):
    from moyai.product_connections import GitLabProjectDiscovery

    assert GitLabProjectDiscovery(token="synthetic-token", base_url=origin).base_url == normalized


@pytest.fixture
async def gitlab_settings_client(bridge, monkeypatch):
    import httpx
    from fastapi import FastAPI, Response

    from moyai.product_connections import routes

    async def authorized(*args, **kwargs):
        return None

    async def request(method, path, **kwargs):
        assert method == "GET"
        assert kwargs["token"] == "synthetic-token"
        assert kwargs["base_url"] == "https://gitlab.com"
        if path == "/projects":
            return [{"id": 7, "path_with_namespace": "group/subgroup/repo", "token": "must-not-leak"}]
        identity = int(path.rsplit("/", 1)[-1])
        return {"id": identity, "path_with_namespace": f"group/subgroup/repo-{identity}"}

    async def verify(credentials):
        return ", ".join(item["full_name"] for item in credentials["repositories"])

    bridge.product.identity = SimpleNamespace(authenticate=authorized, require_request_current=authorized)
    monkeypatch.setattr(bridge.connectors.gitlab, "request", request)
    monkeypatch.setattr(bridge.connectors.gitlab, "verify", verify)
    app = FastAPI()
    app.include_router(routes(bridge))
    response = Response()
    sid = bridge.security.new_session(response)
    cookie = response.headers["set-cookie"].split(";", 1)[0].split("=", 1)[1]
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=bridge.settings.public_url) as client:
        client.cookies.set("workspace_session", cookie)
        client.headers.update({"Origin": bridge.settings.public_url, "X-CSRF-Token": bridge.security.csrf(sid)})
        yield client
