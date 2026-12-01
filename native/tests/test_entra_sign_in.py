"""The signed Microsoft fixture drives the product app and real PostgreSQL at its public URL."""
import asyncio
import base64
import hashlib
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx
import psycopg
import pytest
import pytest_asyncio
from app.schema_migrations import migrate
from fastapi import HTTPException
from pydantic_ai.models.test import TestModel as LocalTestModel
from test_product_deployment import configured
from test_product_deployment import environment as deployment_environment
from test_product_deployment import isolated_postgres as postgres_fixture
from test_product_identity import entra_provider as entra_fixture
from test_product_identity import okta_metadata
from test_product_identity import okta_provider as oidc_fixture

from moyai.api import create_app
from moyai.product_resources import ProductResources
from moyai.product_start import prepare_native_schema
from moyai.runtime import Runtime
from moyai.settings import Settings

environment = deployment_environment
isolated_postgres = postgres_fixture
okta_provider = oidc_fixture
entra_provider = entra_fixture


async def login(state, browser, prefix, name, email=None):
    start = await browser.post(prefix + "/api/auth/entra/start", json={})
    assert start.status_code == 200, start.text
    challenge = parse_qs(urlsplit(start.json()["url"]).query)
    assert challenge["redirect_uri"] == [str(browser.base_url).rstrip("/") + prefix + "/auth/entra/callback"]
    assert challenge["code_challenge_method"] == ["S256"]
    state.claims.update(oid=str(uuid4()), sub=str(uuid4()), name=name, nonce=challenge["nonce"][0])
    if email:
        state.claims["email"] = email
    else:
        state.claims.pop("email", None)
    callback = await browser.get(prefix + "/auth/entra/callback", params={"state": challenge["state"][0], "code": "fixture-code"})
    assert callback.status_code == 303 and "signin=" not in callback.headers["location"]
    exchange = next(req for req in reversed(state.requests) if req.url.path.endswith("/token"))
    fields = parse_qs(exchange.content.decode())
    digest = hashlib.sha256(fields["code_verifier"][0].encode()).digest()
    assert base64.urlsafe_b64encode(digest).rstrip(b"=").decode() == challenge["code_challenge"][0]
    assert fields["redirect_uri"] == challenge["redirect_uri"]
    me = await browser.get(prefix + "/api/me")
    assert me.status_code == 200, me.text
    browser.headers["X-CSRF-Token"] = me.json()["csrf"]
    return me.json()["user"]


@pytest_asyncio.fixture
async def product_app(isolated_postgres, entra_provider, prefix, request):
    st = entra_provider
    env = {**isolated_postgres, **getattr(request, "param", {}), "MOYAI_PUBLIC_URL": "https://moyai.example.test" + prefix,
           "ENTRA_TENANT_ID": st.settings.entra_tenant_id, "ENTRA_CLIENT_ID": st.settings.entra_client_id,
           "ENTRA_CLIENT_SECRET": st.settings.entra_client_secret, "WORKSPACE_PASSWORD": "synthetic-bootstrap-password"}
    config = configured(env)
    source = config.legacy_settings()
    with psycopg.connect(config.database_url, autocommit=True) as db:
        db.execute("CREATE SCHEMA moyai")
    await asyncio.to_thread(migrate, source.model_copy(update={"moyai_database_initialize": True}))
    runtime = Runtime(Settings(_env_file=None), product_config=config)
    coordinator = ProductResources(source.model_copy(update={"moyai_runtime_role": "coordinator"}), runtime.database.engine)
    try:
        await prepare_native_schema(config, apply=True)
        await coordinator.start()
        await coordinator.admit_role()
        await runtime.start(models={runtime.settings.default_model: LocalTestModel()})
        transport = httpx.ASGITransport(app=create_app(runtime, run_dispatcher=False))
        origin = "https://moyai.example.test"
        def browser():
            return st.http_client(transport=transport, base_url=origin, headers={"Origin": origin})
        yield runtime, browser, env
    finally:
        await runtime.close()
        await coordinator.close()


@pytest.mark.parametrize("prefix", ["", "/team"])
async def test_product_entra_registration_roles_private_chats_and_logout(product_app, entra_provider, prefix):
    _, browser, env = product_app
    st = entra_provider
    async with browser() as unassigned:
        start = await unassigned.post(prefix + "/api/auth/entra/start", json={})
        challenge = parse_qs(urlsplit(start.json()["url"]).query)
        denied = await unassigned.get(prefix + "/auth/entra/callback", params={
            "state": challenge["state"][0], "error": "access_denied",
        })
        assert denied.status_code == 303 and "signin=cancelled" in denied.headers["location"]
        assert (await unassigned.get(prefix + "/api/me")).status_code == 401
        assert not any(req.url.path.endswith("/token") for req in st.requests)
    async with browser() as alice, browser() as bob, browser() as admin:
        assert (await alice.get(prefix + "/api/auth/config")).json()["entra_enabled"]
        first = await login(st, alice, prefix, "Alice")
        second = await login(st, bob, prefix, "Bob", "bob@example.test")
        assert first["id"] != second["id"] and first["individual"] and second["individual"]
        private = await alice.post(prefix + "/api/sessions", json={"visibility": "private"})
        assert private.status_code < 300, private.text
        path = prefix + "/api/sessions/" + private.json()["id"]
        assert (await alice.get(path)).status_code == 200
        assert (await bob.get(path)).status_code == 404
        slack = await bob.get(prefix + "/api/connections/slack/personal")
        assert slack.status_code == 200 and slack.json()["available"] and not slack.json()["connected"]
        spend = await bob.get(prefix + "/api/spend")
        assert spend.status_code == 200 and spend.json()["scope"] == "personal"
        assert (await bob.get(prefix + "/api/admin/spend")).status_code == 403
        own = await bob.put(prefix + "/api/settings/memory", json={"content": "Bob's project preferences"})
        assert own.status_code == 200, own.text
        assert (await alice.get(prefix + "/api/settings/memory", params={"namespace": own.json()["namespace"]})).status_code == 404
        accepted = await admin.post(prefix + "/api/login", json={"password": env["WORKSPACE_PASSWORD"]})
        assert accepted.status_code == 200, accepted.text
        admin.headers["X-CSRF-Token"] = accepted.json()["csrf"]
        promotion = await admin.put(prefix + "/api/settings/users/role", json={
            "user_id": first["id"], "revision": 0, "role": "admin",
        })
        assert promotion.status_code == 200, promotion.text
        assert (await alice.get(prefix + "/api/me")).json()["user"]["role"] == "admin"
        assert (await alice.put(prefix + "/api/settings/users/role", json={
            "user_id": second["id"], "revision": 0, "role": "admin",
        })).status_code == 200
        directory = (await alice.get(prefix + "/api/settings/users")).json()
        assert (directory["activity"][0]["actor"], directory["activity"][0]["email"]) == ("Alice", "Bob")
        assert (await alice.post(prefix + "/api/logout")).status_code == 200
        assert (await alice.get(path)).status_code == 401


@pytest.mark.parametrize("product_app", [{
    "OKTA_ISSUER": "https://okta.example.test", "OKTA_CLIENT_ID": "fixture-okta-client",
    "OKTA_CLIENT_SECRET": "fixture-okta-secret", "OKTA_ALLOWED_DOMAINS": "example.test",
    "OKTA_ADMIN_EMAILS": "admin@example.test",
}], indirect=True)
@pytest.mark.parametrize("prefix", ["/team"])
@pytest.mark.parametrize(("first", "second"), [("okta", "entra"), ("entra", "okta")])
async def test_link_microsoft_and_okta_returns_to_the_same_product_account(
    product_app, entra_provider, prefix, first, second,
):
    runtime, browser, env = product_app
    state = entra_provider
    metadata = {"entra": state.metadata, "okta": okta_metadata(env["OKTA_ISSUER"])}
    claims = {
        "entra": dict(state.claims, email="member@example.test"),
        "okta": {"iss": env["OKTA_ISSUER"], "aud": env["OKTA_CLIENT_ID"], "sub": state.profile["sub"],
                 "iat": state.claims["iat"], "exp": state.claims["exp"]},
    }
    state.profile["email"] = "member@example.test"

    async def sign_in(client, provider, *, link=False):
        state.metadata = metadata[provider]
        start = await client.post(f"{prefix}/api/auth/{provider}/start", json={"link": link})
        assert start.status_code == 200
        challenge = parse_qs(urlsplit(start.json()["url"]).query)
        state.claims = dict(claims[provider], nonce=challenge["nonce"][0])
        callback = await client.get(f"{prefix}/auth/{provider}/callback", params={
            "state": challenge["state"][0], "code": "fixture-code",
        })
        assert callback.status_code == 303
        location = urlsplit(callback.headers["location"])
        assert location.path == prefix + "/"
        if link:
            assert (location.query, location.fragment) == ("signin=linked", "settings/sign-in")
        else:
            assert not location.query
        me = await client.get(prefix + "/api/me")
        assert me.status_code == 200
        client.headers["X-CSRF-Token"] = me.json()["csrf"]
        return me.json()["user"]["id"]

    async with browser() as original:
        owner = await sign_in(original, first)
        prior = await runtime.product_identity.current(owner)
        chat = await original.post(prefix + "/api/sessions", json={"visibility": "private"})
        assert chat.is_success
        assert await sign_in(original, second, link=True) == owner
        if first == "okta":
            with pytest.raises(HTTPException) as stale:
                await runtime.product_identity.require_current(prior.grant)
            assert stale.value.status_code == 401
        methods = await original.get(prefix + "/api/auth/identities")
        assert {item["provider"] for item in methods.json()["providers"] if item["linked"]} == {"okta", "entra"}
    for provider in (first, second):
        async with browser() as fresh:
            assert await sign_in(fresh, provider) == owner
            assert (await fresh.get(prefix + "/api/sessions/" + chat.json()["id"])).status_code == 200
