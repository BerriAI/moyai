"""The frontend's generated client is only as honest as the OpenAPI document.

See .agents/skills/e2e-typesafety/SKILL.md. These allowlists may only shrink.
"""

from __future__ import annotations

import re
import warnings
from collections import defaultdict
from pathlib import Path
from types import SimpleNamespace
from typing import cast
from unittest.mock import AsyncMock
from urllib.parse import unquote

import pytest
from app.github_setup import install_json_body_schemas, json_body
from fastapi import FastAPI
from fastapi.routing import _IncludedRouter
from pydantic import BaseModel, Field, create_model

from moyai import dot_gmail_watch
from moyai.automations.product_automations import ProductAutomationService
from moyai.openapi_dump import schema_app

ROOT = Path(__file__).resolve().parents[2]

# Routes that do not return JSON: downloads, streams, redirects, webhooks, static files.
NOT_JSON = {
    ("GET", "/api/files/{artifact_id}"),
    ("GET", "/api/product/sessions/{run_id}/continuation/archive/{member_id}"),
    ("GET", "/api/product/skills/{skill_id}/files/{path}"),
    ("GET", "/api/runs/{run_id}/artifact"),
    ("GET", "/api/sessions/{session_id}/debug-trace"),
    ("GET", "/api/sessions/{session_id}/file-preview/{kind}/{resource_id}/content"),
    ("GET", "/api/sessions/{session_id}/file-preview/{kind}/{resource_id}/download"),
    ("GET", "/api/sessions/{session_id}/messages/{message_id}/source"),
    ("GET", "/api/uploads/{upload_id}"),
    ("GET", "/auth/github/register"),
    ("POST", "/broker/native/v1/{route}"),
    ("POST", "/hooks/automations/{identity}"),
    ("POST", "/hooks/automations/{identity}/{provider}"),
    ("POST", "/hooks/slack"),
    ("POST", "/hooks/slack/events"),
    ("POST", "/hooks/slack/interactions"),
    ("GET", "/oauth/github/app-callback"),
    ("GET", "/oauth/github/callback"),
    ("GET", "/oauth/{provider}/callback"),
    ("GET", "/static/models/moyai.glb"),
    ("GET", "/{path}"),
}

# Frontend modules that may still call the untyped api<T>() transport.
LEGACY_CALLERS = {"native/web/api.ts", "native/web/debug-trace.ts"}


def _routes(routes):
    for route in routes:
        if isinstance(route, _IncludedRouter):
            yield from _routes(route.effective_candidates())
        else:
            yield route


def test_every_json_operation_has_a_response_schema():
    with schema_app() as app, warnings.catch_warnings():
        warnings.simplefilter("ignore", UserWarning)
        document = app.openapi()
    untyped = set()
    for path, item in document["paths"].items():
        for method, operation in item.items():
            ok = next((value for code, value in operation["responses"].items() if code.startswith("2")), {})
            content = ok.get("content", {})
            schema = (content.get("application/json") or content.get("text/event-stream") or {}).get("schema")
            if not schema:
                untyped.add((method.upper(), path))
    assert untyped - NOT_JSON == set(), "Give these routes a Pydantic response model"
    assert NOT_JSON - untyped == set(), "These routes are typed now; remove them from NOT_JSON"


def test_one_handler_per_operation():
    with schema_app() as app:
        handlers = defaultdict(list)
        for route in _routes(app.routes):
            for method in getattr(route, "methods", None) or ():
                if method != "HEAD":
                    handlers[(method, route.path)].append(route.endpoint.__qualname__)
    # The document can describe only one handler per operation; a second one
    # (e.g. a product-mode override) would serve untyped responses.
    shadowed = {key: endpoints for key, endpoints in handlers.items() if len(endpoints) > 1}
    assert shadowed == {}


def test_frontend_calls_the_generated_client():
    legacy = re.compile(r"\bapi(?:Request)?(?:<[^>()]*>)?\(")
    callers = {
        str(path.relative_to(ROOT)) for path in (ROOT / "native/web").rglob("*.ts*")
        if legacy.search(path.read_text())
    }
    assert callers - LEGACY_CALLERS == set(), "Call the generated SDK in native/web/generated/api instead"


def _references(value):
    if isinstance(value, dict):
        if "$ref" in value:
            yield value["$ref"]
        for child in value.values():
            yield from _references(child)
    elif isinstance(value, list):
        for child in value:
            yield from _references(child)


def test_every_local_openapi_reference_resolves():
    with schema_app() as app:
        document = app.openapi()
    unresolved = []
    for reference in set(_references(document)):
        if not reference.startswith("#/"):
            continue
        value = document
        try:
            for segment in unquote(reference[2:]).split("/"):
                value = value[segment.replace("~1", "/").replace("~0", "~")]
        except (KeyError, TypeError):
            unresolved.append(reference)
    assert not unresolved, f"Unresolved OpenAPI references: {sorted(unresolved)}"


def test_gmail_push_body_preserves_nested_validation_schema():
    with schema_app() as app:
        document = app.openapi()
    body = document["paths"]["/hooks/dot/gmail"]["post"]["requestBody"]
    expected = dot_gmail_watch.GmailPushEnvelope.model_json_schema(ref_template="#/components/schemas/{model}")
    definitions = expected.pop("$defs")
    assert body == {"required": True, "content": {"application/json": {"schema": expected}}}
    for name, schema in definitions.items():
        assert document["components"]["schemas"][name] == schema
    message = document["components"]["schemas"]["GmailPushMessage"]
    assert message["required"] == ["data", "messageId"]
    assert message["properties"]["data"]["maxLength"] == 4096
    assert message["properties"]["messageId"]["maxLength"] == 128


def test_manual_body_registration_supports_recursive_models_and_optional_bodies():
    class ManualNode(BaseModel):
        value: str
        children: list[ManualNode] = Field(default_factory=list)

    app = FastAPI()

    @app.post("/manual", openapi_extra=json_body(ManualNode, required=False))
    async def manual() -> bool:
        return True

    install_json_body_schemas(app)
    document = app.openapi()
    body = document["paths"]["/manual"]["post"]["requestBody"]
    reference = "#/components/schemas/ManualNode"
    assert body == {"required": False, "content": {"application/json": {"schema": {"$ref": reference}}}}
    node = document["components"]["schemas"]["ManualNode"]
    assert node["properties"]["children"]["items"] == {"$ref": reference}
    assert node["properties"]["value"]["type"] == "string"
    assert app.openapi() == document


def test_manual_body_registration_rejects_conflicting_component_names():
    class ManualNode(BaseModel):
        value: str
        children: list[ManualNode] = Field(default_factory=list)

    app = FastAPI()

    @app.get("/existing", response_model=create_model("ManualNode", value=(int, ...)))
    async def existing():
        return {"value": 1}

    @app.post("/manual", openapi_extra=json_body(ManualNode))
    async def manual() -> bool:
        return True

    install_json_body_schemas(app)
    for _ in range(2):
        with pytest.raises(ValueError, match="Conflicting OpenAPI body schema: ManualNode"):
            app.openapi()


@pytest.mark.parametrize("authenticated,status", [(False, 401), (True, 413)])
async def test_gmail_schema_documentation_preserves_auth_before_bounded_stream(monkeypatch, authenticated, status):
    events = []

    async def authenticate(*args, **kwargs):
        events.append("authenticate")
        if not authenticated:
            raise dot_gmail_watch.google_push_auth.PushAuthenticationError("Synthetic invalid token.")

    verifier = AsyncMock(side_effect=authenticate)
    monkeypatch.setattr(dot_gmail_watch.google_push_auth, "verify", verifier)
    settings = SimpleNamespace(
        gmail_watch_topic="projects/synthetic/topics/gmail",
        gmail_push_service_account="push@example.test",
        gmail_watch_public_url="", public_url="https://push.example.test",
    )
    service = cast(ProductAutomationService, SimpleNamespace(database=SimpleNamespace(settings=settings)))
    app = FastAPI()
    app.include_router(dot_gmail_watch.routes(service))
    install_json_body_schemas(app)
    app.openapi()
    chunks = iter([b"x" * 8192, b"x" * 8193])

    async def receive():
        events.append("read")
        assert authenticated, "An unauthenticated request must not consume body bytes."
        return {"type": "http.request", "body": next(chunks), "more_body": True}

    responses = []

    async def send(message):
        responses.append(message)

    await app({
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST",
        "scheme": "https", "path": "/hooks/dot/gmail", "raw_path": b"/hooks/dot/gmail",
        "query_string": b"", "headers": [(b"authorization", b"Bearer synthetic-token")],
        "server": ("push.example.test", 443), "client": ("127.0.0.1", 12345), "root_path": "",
    }, receive, send)
    assert responses[0]["status"] == status
    assert events == (["authenticate", "read", "read"] if authenticated else ["authenticate"])
    verifier.assert_awaited_once()
