"""Native-store/Temporal qualification, supplementary to actual-app E2E proof."""

from __future__ import annotations

import hmac
from contextlib import asynccontextmanager

import httpx
from fastapi import HTTPException, Request
from test_product_connections import bridge as bridge  # noqa: PLC0414 - pytest fixture re-export

from moyai.api import COOKIE, create_app
from moyai.contracts import NewSession
from moyai.models import User, new_id
from moyai.preferences.settings_api import routes
from moyai.preferences.settings_models import SettingAutomation
from moyai.security import password_hash


@asynccontextmanager
async def client_for(runtime, user):
    app = create_app(runtime, run_dispatcher=False)
    # Use the actual app mount when integrated. Before parent integration, this
    # narrow mount applies the same native cookie/CSRF dependency.
    if "/api/settings/skills" not in app.openapi()["paths"]:
        async def actor(request: Request):
            identity = runtime.security.read_session(request.cookies.get(COOKIE, ""))
            if not identity:
                raise HTTPException(401)
            current = await runtime.database.user(identity["user"])
            if current.auth_version != identity["version"]:
                raise HTTPException(401)
            if request.method not in {"GET", "HEAD", "OPTIONS"} and not hmac.compare_digest(
                request.headers.get("x-moyai-csrf", ""), identity["csrf"],
            ):
                raise HTTPException(403)
            return current
        app.include_router(routes(runtime, actor))
        # Production mounts this beside the other API routers, before the SPA
        # fallback. This post-construction test mount must do the same.
        app.router.routes.insert(0, app.router.routes.pop())
    token, csrf = runtime.security.issue_session(user.id, user.auth_version)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver",
        cookies={COOKIE: token}, headers={"X-Moyai-CSRF": csrf},
    ) as client:
        yield client


async def member(runtime, *, role="member"):
    async with runtime.database.sessions.begin() as db:
        row = User(
            id=new_id(), username=f"fixture-{new_id()}", display_name="Synthetic member",
            password=password_hash("synthetic-test-password"), role=role,
        )
        db.add(row)
    return row


async def automation(runtime, user, *, paused=False):
    session = await runtime.database.create_session(user, NewSession(visibility="private"))
    async with runtime.database.sessions.begin() as db:
        row = SettingAutomation(
            id=new_id(), owner_id=user.id, owner_auth_version=user.auth_version,
            session_id=session.id, name="Synthetic schedule", prompt=runtime.security.seal("Check test data"),
            model="test", connections="[]", interval_minutes=15, paused=paused, state="ready",
        )
        db.add(row)
    return row


def mcp_connection(**changes):
    return {
        "name": "Synthetic remote MCP", "kind": "mcp", "credential": "",
        "shared": False, "read_only": True, "enabled": True,
        "policy": {"mcp": {"url": "https://mcp.example.test/mcp", "transport": "streamable_http"}},
        **changes,
    }


class MCPPreviewTools:
    def __init__(self, on_list=None, *, authorize=None):
        self.on_list = on_list
        self.authorize = authorize
        self.closed = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        self.closed = True

    async def list_tools(self):
        from mcp.types import Tool, ToolAnnotations

        if self.authorize:
            await self.authorize()
        if self.on_list:
            await self.on_list()
        return [
            Tool(name="read", description="Read records", inputSchema={"type": "object"},
                 annotations=ToolAnnotations(readOnlyHint=True)),
            Tool(name="write", description=None, inputSchema={"type": "object"},
                 annotations=ToolAnnotations(readOnlyHint=False)),
            Tool(name="unknown", description=None, inputSchema={"type": "object"}),
            Tool(name="delete_repository", description=None, inputSchema={"type": "object"},
                 annotations=ToolAnnotations(readOnlyHint=True)),
        ]
