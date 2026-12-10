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
from moyai.gateway_login_models import GatewayCredential
from moyai.inference_usage import INFERENCE_ACTIVITY, InferenceActivity, InferenceUsageTransport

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
        self.bound: dict[str, str] = {}
        self.challenge = ""
        self.issued = 0
        self.team_id = "team-a"
        self.refuse_token = False
        self.down = False
        self.user_id = "alice"
        self.user_role: str | None = None
        self.profile: dict[str, str | None] = {}
        self.models: list[str] | None = None
        self.issuer = GATEWAY

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/v1/models":
            token = request.headers["authorization"].removeprefix("DPoP ")
            assert self.bound[token] == opened_proof(request, "GET", GATEWAY + "/v1/models", token)
            if self.models is None:
                return httpx.Response(503, json={"error": "temporarily_unavailable"})
            return httpx.Response(200, json={"data": [{"id": name} for name in self.models]})
        if path == "/.well-known/litellm-cli-auth":
            return httpx.Response(200, json={
                "issuer": self.issuer, "resource": self.issuer, "authorization_endpoint": self.issuer + "/authorize",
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
        if self.refuse_token:  # True for the answer that a sign-in is no longer good, or what some other refusal says.
            return httpx.Response(400, json={"error": "invalid_grant"} if self.refuse_token is True else self.refuse_token)
        if form["grant_type"] == "authorization_code":
            assert form["code"] == "code-1" and form["redirect_uri"] == CALLBACK
            assert _hash(form["code_verifier"]) == self.challenge
        else:
            assert form == {**form, "grant_type": "refresh_token", "refresh_token": f"refresh-{self.issued}"}
        self.issued += 1
        self.bound[f"access-{self.issued}"] = self.keys[-1]
        return httpx.Response(200, json={
            "access_token": f"access-{self.issued}", "refresh_token": f"refresh-{self.issued}",
            "token_type": self.token_type, "expires_in": self.expires_in, "user_id": self.user_id, "team_id": self.team_id,
            **({"user_role": self.user_role} if self.user_role else {}), **self.profile,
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
