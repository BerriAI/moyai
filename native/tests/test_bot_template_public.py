"""Public snapshot preview never opens a protected application route."""

from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException
from starlette.requests import Request
from test_bot_templates import CONTENT, ready

from moyai.api import create_app
from moyai.bot_template_contracts import BotTemplateLinkCreate
from moyai.bot_template_routes import public_landing


@pytest.mark.parametrize(("method", "path", "allowed"), [
    ("GET", "/bot-template", True),
    ("HEAD", "/bot-template", True),
    ("POST", "/bot-template", False),
    ("POST", "/api/public/bot-template-preview", True),
    ("GET", "/api/public/bot-template-preview", False),
    ("POST", "/api/bot-templates/copy-public", False),
    ("GET", "/api/bot-templates", False),
    ("GET", "/api/me", False),
    ("GET", "/", False),
    ("GET", "/bot-template/extra", False),
    ("GET", "/assets/index-abcdefgh.js", True),
    ("POST", "/assets/index-abcdefgh.js", False),
    ("GET", "/assets/appearance.js", True),
    ("GET", "/assets/unhashed-private.json", False),
    ("GET", "/assets/nested/index-abcdefgh.js", False),
])
def test_only_preview_and_public_application_assets_bypass_the_product_gate(method, path, allowed):
    request = Request({"type": "http", "method": method, "path": path, "headers": []})
    assert public_landing(request) == allowed


async def test_anonymous_preview_works_when_application_requires_product_access(runtime, actor, monkeypatch):
    _, template, _ = await ready(runtime, actor)
    service = runtime.database.bot_templates
    link = await service.public_link(actor, template.id, BotTemplateLinkCreate(revision=2, acknowledge_public=True))
    app = create_app(runtime, run_dispatcher=False)

    async def gate(product, request):
        raise HTTPException(401, "Organization access required.")

    with monkeypatch.context() as changed:
        changed.setattr("moyai.product_access.access_session", gate)
        changed.setattr(runtime, "product", SimpleNamespace())
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver") as client:
            preview = await client.post("/api/public/bot-template-preview", json={"token": link.token})
            assert preview.status_code == 200 and preview.json()["content"] == CONTENT.model_dump()
            assert preview.headers["Cache-Control"] == "no-store"
            assert (await client.get("/bot-template")).status_code == 200
            for path in ("/", "/api/me", "/api/bot-templates", f"/api/bots/{template.source_bot_id}"):
                assert (await client.get(path)).status_code == 401
            assert (await client.post("/api/bot-templates/copy-public", json={
                **CONTENT.model_dump(), "token": link.token, "request_key": "unauthenticated",
            })).status_code == 401
            assert (await client.post("/api/public/bot-template-preview", json={"token": link.token},
                                     headers={"Origin": "https://another.example"})).status_code == 403
    assert len(await runtime.database.bots.list(actor)) == 1
