"""Sign-in through LiteLLM Gateway and model calls made as the signed-in person."""

from __future__ import annotations

import base64
import hashlib
import json
import time
from urllib.parse import parse_qs, urlsplit

import httpx
import httpx2
import jwt
import pytest
from sqlalchemy import select

from moyai.api import create_app
from moyai.contracts import RunScope
from moyai.gateway_login import SIGN_IN_AGAIN
from moyai.gateway_login_models import GatewayCredential
from moyai.inference_usage import INFERENCE_ACTIVITY, InferenceActivity, InferenceUsageTransport
from moyai.models import User

GATEWAY = "https://llm.example"
MOYAI = "https://moyai.example"
CALLBACK = MOYAI + "/auth/litellm/callback"


def _hash(value: str) -> str:
    return base64.urlsafe_b64encode(hashlib.sha256(value.encode()).digest()).rstrip(b"=").decode()


def opened_proof(request, method: str, url: str, token: str | None = None) -> str:
    """The thumbprint-bearing public key of a proof that is valid for this request, as the gateway checks it."""
    proof = request.headers["dpop"]
    header = jwt.get_unverified_header(proof)
    assert header["typ"] == "dpop+jwt" and "d" not in header["jwk"]
    claims = jwt.decode(proof, jwt.PyJWK(header["jwk"]).key, algorithms=["ES256"])
    assert (claims["htm"], claims["htu"]) == (method, url)
    assert abs(time.time() - claims["iat"]) < 60 and claims["jti"]
    assert claims.get("ath") == (_hash(token) if token else None)
    return json.dumps(header["jwk"], sort_keys=True)


class Gateway:
    """A stand-in LiteLLM Gateway that checks what the real one checks."""

    def __init__(self, *, token_type: str = "DPoP", expires_in: int = 600):
        self.token_type, self.expires_in = token_type, expires_in
        self.registered: list[list[str]] = []
        self.revoked: list[dict[str, str]] = []
        self.keys: list[str] = []
        self.challenge = ""
        self.issued = 0
        self.refuse_token = False
        self.down = False
        self.user_role: str | None = None

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/.well-known/litellm-cli-auth":
            return httpx.Response(200, json={
                "issuer": GATEWAY, "resource": GATEWAY, "authorization_endpoint": GATEWAY + "/authorize",
                "dpop_signing_alg_values_supported": ["ES256"],
            })
        if path == "/register":
            self.registered.append(json.loads(request.content)["redirect_uris"])
            return httpx.Response(201, json={"client_id": "client-1"})
        form = {key: values[0] for key, values in parse_qs(request.content.decode()).items()}
        if path == "/revoke":
            self.revoked.append(form)
            return httpx.Response(200, json={})
        assert path == "/token" and form["client_id"] == "client-1" and form["resource"] == GATEWAY
        self.keys.append(opened_proof(request, "POST", GATEWAY + "/token"))
        if self.down:
            return httpx.Response(503, json={"error": "temporarily_unavailable"})
        if self.refuse_token:
            return httpx.Response(400, json={"error": "invalid_grant"})
        if form["grant_type"] == "authorization_code":
            assert form["code"] == "code-1" and form["redirect_uri"] == CALLBACK
            assert _hash(form["code_verifier"]) == self.challenge
        else:
            assert form == {**form, "grant_type": "refresh_token", "refresh_token": f"refresh-{self.issued}"}
        self.issued += 1
        return httpx.Response(200, json={
            "access_token": f"access-{self.issued}", "refresh_token": f"refresh-{self.issued}",
            "token_type": self.token_type, "expires_in": self.expires_in, "user_id": "alice", "team_id": "team-a",
            **({"user_role": self.user_role} if self.user_role else {}),
        })


@pytest.fixture
def gateway(runtime):
    runtime.settings.gateway_login = True
    runtime.settings.gateway_url = GATEWAY + "/v1"
    runtime.settings.public_url = MOYAI
    runtime.settings.secure_cookies = True
    fake = Gateway()
    runtime.database.gateway_login_transport = httpx.MockTransport(fake)
    return fake


def browser(runtime) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(runtime, run_dispatcher=False)), base_url=MOYAI,
    )


async def sign_in(client: httpx.AsyncClient, gateway: Gateway, **callback) -> httpx.Response:
    started = await client.post("/api/auth/litellm/start")
    assert started.status_code == 200
    query = {key: values[0] for key, values in parse_qs(urlsplit(started.json()["url"]).query).items()}
    assert started.json()["url"].startswith(GATEWAY + "/authorize?")
    assert query == {
        "response_type": "code", "client_id": "client-1", "redirect_uri": CALLBACK, "state": query["state"],
        "code_challenge": query["code_challenge"], "code_challenge_method": "S256", "resource": GATEWAY,
    }
    flow_cookie = started.headers["set-cookie"].lower()
    assert "httponly" in flow_cookie and "secure" in flow_cookie and "samesite=lax" in flow_cookie
    gateway.challenge = query["code_challenge"]
    return await client.get("/auth/litellm/callback", params={"code": "code-1", "state": query["state"], **callback})


async def saved_credential(runtime) -> tuple[GatewayCredential, dict]:
    async with runtime.database.sessions() as db:
        row = (await db.scalars(select(GatewayCredential))).one()
        return row, json.loads(runtime.security.unseal(row.encrypted))


async def model_request(runtime, actor_id: str) -> httpx2.Request:
    """One model request through the real transport, as a turn run by ``actor_id`` sends it."""
    sent: list[httpx2.Request] = []

    async def provider(request):
        sent.append(request)
        return httpx2.Response(200, json={"id": "response-1", "object": "response", "status": "completed"})

    context = InferenceActivity(runtime.database, RunScope("session", "turn", actor_id, "route-alias"), "attempt-1")
    token = INFERENCE_ACTIVITY.set(context)
    try:
        async with httpx2.AsyncClient(transport=InferenceUsageTransport(httpx2.MockTransport(provider))) as client:
            await client.post(
                GATEWAY + "/v1/responses", json={"model": "route-alias", "input": "hello"},
                headers={"Authorization": "Bearer deployment-key"},
            )
    finally:
        INFERENCE_ACTIVITY.reset(token)
    return sent[0]


async def test_gateway_sign_in_is_off_unless_the_deployment_enables_it(runtime):
    async with browser(runtime) as client:
        assert (await client.get("/api/auth/config")).json()["gateway_enabled"] is False
        assert (await client.post("/api/auth/litellm/start")).status_code == 409
        assert (await client.get("/auth/litellm/callback", params={"code": "c", "state": "s"})).status_code == 409


async def test_signing_in_creates_a_member_and_runs_their_model_calls_with_a_key_bound_credential(runtime, gateway):
    async with browser(runtime) as client:
        assert (await client.get("/api/auth/config")).json()["gateway_enabled"] is True
        finished = await sign_in(client, gateway)
        assert (finished.status_code, finished.headers["location"]) == (303, "/")
        me = (await client.get("/api/me")).json()
    assert gateway.registered == [[CALLBACK]]
    assert (me["user"]["name"], me["user"]["role"]) == ("alice", "member")
    row, saved = await saved_credential(runtime)
    assert row.user_id == me["user"]["id"]
    assert "access-1" not in row.encrypted and "PRIVATE KEY" not in row.encrypted
    assert (saved["access_token"], saved["refresh_token"], saved["bound"], saved["team_id"]) == (
        "access-1", "refresh-1", True, "team-a",
    )

    request = await model_request(runtime, row.user_id)
    assert request.headers["authorization"] == "DPoP access-1"
    assert opened_proof(request, "POST", GATEWAY + "/v1/responses", "access-1") == gateway.keys[0]

    async with runtime.database.sessions() as db:
        admin = (await db.scalars(select(User).where(User.username == "admin"))).one()
    shared = await model_request(runtime, admin.id)
    assert shared.headers["authorization"] == "Bearer deployment-key" and "dpop" not in shared.headers


async def test_an_expiring_credential_is_renewed_with_the_same_key_before_the_model_call(runtime, gateway):
    gateway.expires_in = 30
    async with browser(runtime) as client:
        await sign_in(client, gateway)
    row, _ = await saved_credential(runtime)
    request = await model_request(runtime, row.user_id)
    assert request.headers["authorization"] == "DPoP access-2"
    assert opened_proof(request, "POST", GATEWAY + "/v1/responses", "access-2") == gateway.keys[0]
    assert gateway.keys[0] == gateway.keys[1]
    renewed, saved = await saved_credential(runtime)
    assert (renewed.revision, saved["refresh_token"]) == (row.revision + 1, "refresh-2")

    gateway.down = True
    with pytest.raises(httpx.HTTPStatusError):
        await model_request(runtime, row.user_id)
    gateway.down = False
    assert (await model_request(runtime, row.user_id)).headers["authorization"] == "DPoP access-3"

    gateway.refuse_token = True
    with pytest.raises(PermissionError, match=SIGN_IN_AGAIN):
        await model_request(runtime, row.user_id)
    assert (await saved_credential(runtime))[1]["refresh_token"] == "refresh-3"


async def test_a_gateway_that_issues_an_unbound_credential_gets_a_plain_bearer_token(runtime, gateway):
    gateway.token_type = "Bearer"
    async with browser(runtime) as client:
        await sign_in(client, gateway)
    row, _ = await saved_credential(runtime)
    request = await model_request(runtime, row.user_id)
    assert request.headers["authorization"] == "Bearer access-1" and "dpop" not in request.headers


@pytest.mark.parametrize("tamper", ["state", "cookie", "error", "token"])
async def test_a_callback_that_does_not_belong_to_this_browsers_sign_in_creates_nothing(runtime, gateway, tamper):
    async with browser(runtime) as client:
        if tamper == "token":
            gateway.refuse_token = True
            finished = await sign_in(client, gateway)
        elif tamper == "error":
            finished = await sign_in(client, gateway, error="access_denied")
        elif tamper == "state":
            finished = await sign_in(client, gateway, state="another-browsers-state")
        else:
            await client.post("/api/auth/litellm/start")
            client.cookies.clear()
            finished = await client.get("/auth/litellm/callback", params={"code": "code-1", "state": "s"})
        assert finished.status_code == 303
        assert finished.headers["location"] == ("/?signin=cancelled" if tamper == "error" else "/?signin=failed")
        assert (await client.get("/api/me")).status_code == 401
    async with runtime.database.sessions() as db:
        assert (await db.scalars(select(GatewayCredential))).all() == []
        assert (await db.scalars(select(User).where(User.username == "litellm:alice"))).all() == []


async def test_signing_out_revokes_the_grant_and_never_falls_back_to_the_deployment_key(runtime, gateway):
    async with browser(runtime) as client:
        await sign_in(client, gateway)
        session = dict(client.cookies)
        client.headers["X-Moyai-CSRF"] = (await client.get("/api/me")).json()["csrf"]
        assert (await client.post("/api/logout")).status_code == 200
        client.cookies.update(session)
        assert (await client.get("/api/me")).status_code == 401
    assert gateway.revoked == [{"token": "refresh-1", "client_id": "client-1"}]
    row, saved = await saved_credential(runtime)
    assert saved == {}
    with pytest.raises(PermissionError, match=SIGN_IN_AGAIN):
        await model_request(runtime, row.user_id)

    async with browser(runtime) as client:
        await sign_in(client, gateway)
        assert (await client.get("/api/me")).status_code == 200
    assert (await model_request(runtime, row.user_id)).headers["authorization"] == "DPoP access-2"


async def test_a_gateway_proxy_admin_signs_in_as_an_administrator(runtime, gateway):
    gateway.user_role = "proxy_admin"
    async with browser(runtime) as client:
        await sign_in(client, gateway)
        assert (await client.get("/api/me")).json()["user"]["role"] == "admin"
