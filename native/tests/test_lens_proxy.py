import json
from collections.abc import Callable

import httpx
import pytest
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

from moyai.lens import LensProxy
from moyai.openapi_dump import schema_app
from moyai.settings import Settings

LENS = "http://127.0.0.1:4318"
MOYAI = "https://moyai.example"
SESSION = "00000000-0000-0000-0000-000000000001"
TRACE = "a" * 32


def client_for(handler: Callable[[httpx.Request], httpx.Response], public_url: str = MOYAI) -> TestClient:
    async def authenticate(request: Request) -> None:
        if request.cookies.get("workspace_session") != "workspace":
            raise HTTPException(401, "Sign in.")

    app = FastAPI()
    app.include_router(LensProxy(LENS, public_url, transport=httpx.MockTransport(handler)).router(authenticate))
    client = TestClient(app, base_url=MOYAI)
    client.cookies.set("workspace_session", "workspace")
    return client


def reply(content: bytes = b"ok", *, status: int = 200, headers=()) -> httpx.Response:
    return httpx.Response(status, headers=list(headers), stream=httpx.ByteStream(content))


def test_app_does_not_mount_lens_by_default(monkeypatch):
    monkeypatch.delenv("MOYAI_LENS_URL", raising=False)
    monkeypatch.delenv("LENS_URL", raising=False)
    assert not Settings().lens_url
    with schema_app() as app:
        assert TestClient(app).get("/lens/ui/").status_code == 404


def test_moyai_requires_sign_in_for_enabled_mount(monkeypatch):
    monkeypatch.setenv("MOYAI_LENS_URL", LENS)
    with schema_app() as app:
        client = TestClient(app)
        for path in ("/lens", "/lens/ui/", "/lens/auth/session"):
            assert client.get(path).status_code == 401


def test_ui_mount_query_and_response_headers():
    def upstream(request: httpx.Request):
        assert str(request.url) == f"{LENS}/ui/_next/static/app.js?a=one&a=two%2Bthree"
        assert request.headers["x-lens-ui-mount"] == "/lens/ui"
        assert "cookie" not in request.headers
        assert "x-extra" not in request.headers
        assert "connection" not in request.headers
        return reply(b"app", headers=[
            ("content-type", "text/javascript"), ("connection", "content-chunk"),
            ("content-chunk", "ignored"), ("x-lens-ui-auth", "bearer-v1"),
        ])

    client = client_for(upstream)
    result = client.get("/lens/ui/_next/static/app.js?a=one&a=two%2Bthree", headers={
        "x-lens-ui-mount": "/bad", "connection": "x-extra", "x-extra": "ignored",
    })
    assert result.status_code == 200
    assert result.content == b"app"
    assert result.headers["content-type"] == "text/javascript"
    assert "content-chunk" not in result.headers
    assert "connection" not in result.headers


@pytest.mark.parametrize(("browser_path", "lens_path"), [
    ("/lens/auth/session", "/auth/session"),
    ("/lens/v1/traces/query", "/v1/traces/query"),
    ("/lens/admin/tracing/keys", "/lens/admin/tracing/keys"),
])
def test_api_proxy_remaps_origin_and_only_forwards_lens_cookie(browser_path, lens_path):
    def upstream(request: httpx.Request):
        assert request.method == "POST"
        assert request.url.path == lens_path
        assert json.loads(request.content) == {"example": "body"}
        assert request.headers["origin"] == LENS
        assert request.headers["cookie"] == "lens_session=separate"
        assert "authorization" not in request.headers
        assert "x-csrf-token" not in request.headers
        return reply(headers=[
            ("set-cookie", "lens_session=updated; Path=/; HttpOnly; SameSite=Strict; Domain=other.example"),
            ("set-cookie", "workspace_session=unrelated; Path=/"),
        ])

    client = client_for(upstream)
    client.cookies.set("moyai_lens_session", "separate")
    result = client.post(browser_path, json={"example": "body"}, headers={
        "origin": MOYAI, "authorization": "not-forwarded", "x-csrf-token": "not-forwarded",
    })
    assert result.status_code == 200
    cookies = result.headers.get_list("set-cookie")
    assert len(cookies) == 1
    assert cookies[0] == "moyai_lens_session=updated; HttpOnly; Path=/lens/; SameSite=Strict; Secure"


@pytest.mark.parametrize("request_origin", [None, "https://other.example"])
def test_write_rejects_untrusted_origin(request_origin):
    def upstream(_request):
        pytest.fail("An untrusted request reached Lens.")

    result = client_for(upstream).post("/lens/auth/session", headers={"origin": request_origin} if request_origin else {})
    assert result.status_code == 403


def test_prefixed_mount_and_cookie_deletion():
    def upstream(request: httpx.Request):
        assert request.headers["x-lens-ui-mount"] == "/moyai/lens/ui"
        return reply(status=307, headers=[
            ("location", "/moyai/lens/ui/"),
            ("set-cookie", 'lens_session=""; Path=/; Max-Age=0'),
        ])

    client = client_for(upstream, MOYAI + "/moyai")
    result = client.get("/lens/ui", follow_redirects=False)
    assert result.headers["location"] == "/moyai/lens/ui/"
    assert result.headers["set-cookie"] == 'moyai_lens_session=""; HttpOnly; Max-Age=0; Path=/moyai/lens/; Secure'


def test_session_deep_link_resolves_actual_trace_with_lens_auth():
    def upstream(request: httpx.Request):
        assert request.method == "POST"
        assert request.url.path == "/v1/traces/query"
        assert request.headers["cookie"] == "lens_session=separate"
        sql = json.loads(request.content)["sql"]
        assert f"'moyai_session_id') = '{SESSION}'" in sql
        return httpx.Response(200, json={"data": [{"trace_id": TRACE}]})

    client = client_for(upstream)
    client.cookies.set("moyai_lens_session", "separate")
    result = client.get(f"/lens/ui/?moyai_session={SESSION}", follow_redirects=False)
    assert result.status_code == 303
    assert result.headers["location"] == f"/lens/ui/?tab=traces&trace={TRACE}"


def test_session_deep_link_with_no_trace_does_not_show_other_runs():
    client = client_for(lambda _request: httpx.Response(200, json={"data": []}))
    client.cookies.set("moyai_lens_session", "separate")
    result = client.get(f"/lens/ui/?moyai_session={SESSION}", follow_redirects=False)
    assert result.headers["location"] == f"/lens/ui/?tab=traces&q=trace_id%3A{SESSION}"


def test_mount_prompts_for_lens_sign_in_then_serves_lens_ui():
    def upstream(request: httpx.Request):
        if request.method == "POST":
            assert request.url.path == "/auth/session"
            assert json.loads(request.content) == {"token": "entered-once"}
            return reply(headers=[("set-cookie", "lens_session=separate; Path=/")])
        assert request.headers["cookie"] == "lens_session=separate"
        if request.url.path == "/auth/session":
            return reply()
        assert request.url.path == "/ui/"
        assert request.headers["x-lens-ui-mount"] == "/lens/ui"
        return reply(b"Live Lens UI")

    client = client_for(upstream)
    unsigned = client.get(f"/lens/ui/?moyai_session={SESSION}")
    assert "Sign in to Lens" in unsigned.text
    assert "entered-once" not in unsigned.text
    assert unsigned.headers["cache-control"] == "no-store"
    assert client.post("/lens/auth/session", json={"token": "entered-once"}, headers={"origin": MOYAI}).status_code == 200
    assert client.get("/lens/ui/").text == "Live Lens UI"
