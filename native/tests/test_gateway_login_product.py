"""Login via LiteLLM Gateway and username accounts on the product app, with its accounts in real PostgreSQL."""

from __future__ import annotations

import asyncio
import hashlib
import json
import time
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import httpx
import psycopg
import pytest
import pytest_asyncio
from app.connector_errors import ConnectorError
from app.schema_migrations import migrate
from fastapi import HTTPException
from pydantic_ai.models.test import TestModel as LocalTestModel
from sqlalchemy import func, select, update
from test_bot_slack_events import event, signed
from test_bot_slack_installations import slack_sdk
from test_bot_teams import APP, TENANT, activity, recorded_channel
from test_gateway_login import CALLBACK, GATEWAY, MOYAI, Gateway, saved_credential, sign_in
from test_product_deployment import configured
from test_product_deployment import environment as deployment_environment
from test_product_deployment import isolated_postgres as postgres_fixture

from moyai.api import create_app
from moyai.bot_slack_models import BotSlackInboxSchedule
from moyai.bot_teams import BotTeamsApp, BotTeamsMessage
from moyai.gateway_login_models import GatewayCredential
from moyai.models import SlackInbox, Turn
from moyai.product_identity import ProductGrant
from moyai.product_resources import ProductResources
from moyai.product_start import prepare_native_schema
from moyai.runtime import Runtime
from moyai.settings import Settings

environment = deployment_environment
isolated_postgres = postgres_fixture
__all__ = ["slack_sdk"]


@pytest.fixture
def runtime(product):
    return product[0]
ACCOUNT = "litellm:" + hashlib.sha256(GATEWAY.encode()).hexdigest() + ":alice"
PASSWORD = "synthetic-bootstrap-password"


@pytest_asyncio.fixture
async def product(isolated_postgres, request):
    config = configured({
        **isolated_postgres, "MOYAI_PUBLIC_URL": MOYAI, "LITELLM_API_BASE": GATEWAY + "/v1",
        "MOYAI_GATEWAY_LOGIN": "true", "WORKSPACE_PASSWORD": PASSWORD,
        "MOYAI_DATABASE_POOL_SIZE": str(getattr(request, "param", 8)),
    })
    source = config.legacy_settings()
    with psycopg.connect(config.database_url, autocommit=True) as db:
        db.execute("CREATE SCHEMA moyai")
    await asyncio.to_thread(migrate, source.model_copy(update={"moyai_database_initialize": True}))
    runtime = Runtime(Settings(_env_file=None), product_config=config)
    coordinator = ProductResources(source.model_copy(update={"moyai_runtime_role": "coordinator"}), runtime.database.engine)
    gateway = Gateway()
    runtime.database.gateway_login_transport = httpx.MockTransport(gateway)
    try:
        await prepare_native_schema(config, apply=True)
        await coordinator.start()
        await coordinator.admit_role()
        await runtime.start(models={runtime.settings.default_model: LocalTestModel()})
        transport = httpx.ASGITransport(app=create_app(runtime, run_dispatcher=False))
        yield runtime, gateway, lambda: httpx.AsyncClient(transport=transport, base_url=MOYAI, headers={"Origin": MOYAI})
    finally:
        await runtime.close()
        await coordinator.close()


async def test_signing_in_creates_one_product_member_whom_an_administrator_can_promote(product):
    _, gateway, browser = product
    async with browser() as alice, browser() as again, browser() as admin:
        assert (await alice.get("/api/auth/config")).json()["gateway_enabled"]
        assert (await sign_in(alice, gateway)).headers["location"] == "/"
        me = (await alice.get("/api/me")).json()
        assert me["user"] == {"id": ACCOUNT, "name": "alice", "role": "member", "individual": True}
        await sign_in(again, gateway)
        assert (await again.get("/api/me")).json()["user"]["id"] == ACCOUNT

        await gateway_administrator(admin, gateway)
        listed = [user for user in (await admin.get("/api/settings/users")).json()["users"] if user["id"] == ACCOUNT]
        assert [(user["role"], user["revision"]) for user in listed] == [("member", 0)]
        promoted = await admin.put("/api/settings/users/role", json={"user_id": ACCOUNT, "role": "admin", "revision": 0})
        assert promoted.status_code == 200, promoted.text
        assert (await alice.get("/api/me")).json()["user"]["role"] == "admin"

        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        private = await alice.post("/api/sessions", json={"visibility": "private"})
        assert private.status_code < 300, private.text


async def test_signing_out_ends_every_session_of_that_person_and_revokes_the_gateway_grant(product):
    runtime, gateway, browser = product
    async with browser() as alice, browser() as elsewhere:
        await sign_in(elsewhere, gateway)
        await sign_in(alice, gateway)
        session = dict(alice.cookies)
        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        assert (await alice.post("/api/logout")).status_code == 200
        alice.cookies.update(session)
        assert (await alice.get("/api/me")).status_code == 401
        assert (await elsewhere.get("/api/me")).status_code == 401
    assert gateway.revoked == [{"token": "refresh-2", "client_id": "client-1"}]
    assert (await saved_credential(runtime))[1] == {}

    async with browser() as alice:
        await sign_in(alice, gateway)
        assert (await alice.get("/api/me")).json()["user"]["id"] == ACCOUNT


async def test_an_account_stops_working_when_the_deployment_turns_gateway_sign_in_off(product):
    runtime, gateway, browser = product
    async with browser() as alice:
        await sign_in(alice, gateway)
        assert (await alice.get("/api/me")).status_code == 200
        runtime.product.settings.moyai_gateway_login = False
        assert (await alice.get("/api/me")).status_code == 401


async def test_pointing_the_deployment_at_a_different_gateway_starts_over_with_its_users(product):
    runtime, gateway, browser = product
    client = runtime.database.gateway_login_client

    async def restart_on(issuer: str) -> None:
        gateway.issuer, client._registration = issuer, None
        await client.warm(runtime.database, CALLBACK)

    async with browser() as alice:
        await sign_in(alice, gateway)
        await restart_on("https://other.example")
        assert (await alice.get("/api/me")).status_code == 401  # Before anyone has signed in through it.
        # Pointed back, each person has their account again once they sign in.
        await restart_on(GATEWAY)
        assert (await alice.get("/api/me")).status_code == 401
        assert (await sign_in(alice, gateway)).headers["location"] == "/"
        assert (await alice.get("/api/me")).json()["user"]["id"] == ACCOUNT
        # A sign-in does the same, for a rollout during which two processes disagree about the gateway.
        other = {"issuer": "https://other.example", "sub": "alice", "name": "Alice"}
        moved = await asyncio.to_thread(runtime.product.store.oidc_identity, "litellm", other)
        assert moved != ACCOUNT and (await alice.get("/api/me")).status_code == 401
        assert (await sign_in(alice, gateway)).headers["location"] == "/"
    # Only one gateway's users are current, so a gateway user ID names one person.
    async with runtime.database.sessions.begin() as db:
        assert (await runtime.product_identity.individual_recipient(db, email="alice")).id == ACCOUNT
    with pytest.raises(HTTPException):
        await runtime.product_identity.current(moved)


async def test_gateway_move_requires_new_consent_for_the_original_account(product, monkeypatch):
    import test_gateway_login
    from app.gateway_origin_move import GatewayOriginMove

    from moyai.gateway_login import active_resource_connection, sign_in_stands, signed_in

    runtime, gateway, browser = product
    database = runtime.database
    issuer = "https://new.example"
    api = "https://private.example"
    async with browser() as alice:
        await sign_in(alice, gateway)
        before = (await alice.get("/api/connections")).json()[0]["id"]
        monkeypatch.setattr(test_gateway_login, "GATEWAY", issuer)
        runtime.settings.gateway_url = api + "/v1"
        runtime.settings.gateway_origin_move = GatewayOriginMove(
            previous_public_url=MOYAI, public_url=MOYAI, previous_issuer=GATEWAY, issuer=issuer, gateway=api,
        )
        assert not await signed_in(database, ACCOUNT)
        async with database.sessions.begin() as db:
            assert not await sign_in_stands(database, db, ACCOUNT)
            assert await active_resource_connection(database, db, ACCOUNT) is None
        client = database.gateway_login_client
        await client.close()
        gateway.issuer = "https://unexpected.example"
        with pytest.raises(ValueError, match="configured move"):
            await client.registration(database, CALLBACK)
        assert (await alice.get("/api/me")).status_code == 200
        gateway.issuer = issuer
        await sign_in(alice, gateway)
        assert (await alice.get("/api/me")).json()["user"]["id"] == ACCOUNT
        assert (await alice.get("/api/connections")).json()[0]["id"] != before
        assert await signed_in(database, ACCOUNT)
        assert (await saved_credential(runtime))[1]["issuer"] == issuer


async def gateway_administrator(client: httpx.AsyncClient, gateway: Gateway) -> None:
    """Sign in a second gateway user, whom the gateway calls a proxy admin."""
    gateway.user_id, gateway.user_role = "root", "proxy_admin"
    try:
        await sign_in(client, gateway)
    finally:
        gateway.user_id, gateway.user_role = "alice", None
    client.headers["X-CSRF-Token"] = (await client.get("/api/me")).json()["csrf"]


async def administrator(client: httpx.AsyncClient, **login) -> None:
    accepted = await client.post("/api/login", json={"password": PASSWORD, **login})
    assert accepted.status_code == 200, accepted.text
    client.headers["X-CSRF-Token"] = accepted.json()["csrf"]


async def test_the_gateway_is_the_only_way_to_sign_in_while_its_sign_in_is_on(product):
    runtime, gateway, browser = product
    settings = runtime.product.settings
    settings.okta_issuer, settings.okta_client_id, settings.okta_client_secret = "https://okta.example.com", "id", "secret"
    settings.okta_allowed_domains, settings.okta_admin_emails = "okta.example.com", "dana@okta.example.com"

    async def offered(client: httpx.AsyncClient) -> dict[str, bool]:
        config = (await client.get("/api/auth/config")).json()
        return {name: config[name + "_enabled"] for name in ("password", "google", "okta", "entra")}

    async with browser() as earlier, browser() as visitor:
        settings.moyai_gateway_login = False
        await administrator(earlier)
        assert await offered(visitor) == {"password": True, "google": False, "okta": True, "entra": False}
        bob = {"username": "bob", "display_name": "Bob Builder", "password": "a first private password", "role": "admin"}
        assert (await earlier.post("/api/settings/users", json=bob)).status_code == 201
        accounts = ("account:bob", "shared:password:admin")
        assert [(await runtime.product.identity.current(account)).role for account in accounts] == ["admin", "admin"]
        earlier_people = {person["id"] for person in (await earlier.get("/api/settings/users")).json()["users"]}
        assert earlier_people >= {"account:bob", "dana@okta.example.com"}

        settings.moyai_gateway_login = True
        assert (await visitor.get("/api/auth/config")).json()["gateway_enabled"]
        assert await offered(visitor) == {"password": False, "google": False, "okta": False, "entra": False}
        assert (await earlier.get("/api/me")).status_code == 401  # A session from before the gateway signed people in.
        for account in accounts:  # Work saved under an account from before runs as nobody.
            with pytest.raises(HTTPException) as cut_off:
                await runtime.product.identity.current(account)
            assert cut_off.value.status_code == 401
        assert (await visitor.post("/api/login", json={"password": PASSWORD})).status_code == 403
        assert (await visitor.post("/api/login", json={"username": "bob", "password": PASSWORD})).status_code == 403
        assert (await visitor.post("/api/auth/okta/start", json={})).status_code == 409
        await gateway_administrator(visitor, gateway)
        people = (await visitor.get("/api/settings/users")).json()["users"]
        assert [(person["id"], person["role"]) for person in people] == [(ACCOUNT.replace("alice", "root"), "admin")]
        demoted = await visitor.put("/api/settings/users/role", json={"user_id": people[0]["id"], "role": "member", "revision": people[0]["revision"]})
        assert demoted.status_code == 409 and "at least one administrator" in demoted.text  # Bob and Dana no longer count.
        assert (await visitor.post("/api/settings/users", json={**bob, "username": "carol"})).status_code == 409
        chat = (await visitor.post("/api/sessions", json={"visibility": "restricted"})).json()["id"]
        assert (await visitor.get(f"/api/sessions/{chat}/sharing/people", params={"q": "Bob"})).json() == []


async def test_an_administrator_gives_a_person_a_username_and_password_of_their_own(product):
    runtime, _, browser = product
    runtime.product.settings.moyai_gateway_login = False
    secret, replacement = "a first private password", "a second private password"
    async with browser() as admin, browser() as bob, browser() as elsewhere:
        await administrator(admin)
        created = await admin.post("/api/settings/users", json={
            "username": "bob", "display_name": "Bob Builder", "password": secret, "role": "member",
        })
        assert created.status_code == 201, created.text
        assert (await admin.post("/api/settings/users", json={
            "username": "bob", "display_name": "Impostor", "password": secret,
        })).status_code == 409
        assert (await bob.post("/api/login", json={"username": "bob", "password": "not the password"})).status_code == 401
        assert (await bob.post("/api/login", json={"username": "nobody", "password": secret})).status_code == 401

        await administrator(bob, username="bob", password=secret)
        await administrator(elsewhere, username="bob", password=secret)
        me = (await bob.get("/api/me")).json()["user"]
        assert me == {"id": "account:bob", "name": "Bob Builder", "role": "member", "individual": True}
        assert (await bob.post("/api/sessions", json={"visibility": "private"})).status_code < 300
        assert (await bob.post("/api/settings/users", json={
            "username": "mallory", "display_name": "Mallory", "password": secret,
        })).status_code == 403
        # A username account is a person like any other: it carries no email, and none is asked for.
        learning = await bob.put("/api/product/skill-learning/personal", json={"enabled": True, "revision": 0})
        assert learning.status_code == 200, learning.text
        person = await runtime.product_identity.current("account:bob")
        async with runtime.database.sessions.begin() as db:
            turn = SimpleNamespace(product_grant=person.grant, surface="web")
            assert (await runtime.product_automations.management_principal(db, turn)).id == "account:bob"

        listed, = [user for user in (await admin.get("/api/settings/users")).json()["users"] if user["id"] == "account:bob"]
        assert (listed["username"], listed["display_name"], listed["role"], listed["enabled"]) == ("bob", "Bob Builder", "member", True)
        promoted = await admin.patch("/api/settings/users/account:bob", json={"role": "admin", "display_name": "Robert"})
        assert promoted.status_code == 200, promoted.text
        me = (await bob.get("/api/me")).json()["user"]
        assert (me["name"], me["role"]) == ("Robert", "admin")

        reset = await admin.patch("/api/settings/users/account:bob", json={"password": replacement})
        assert reset.status_code == 200, reset.text
        assert (await bob.get("/api/me")).status_code == 401
        assert (await elsewhere.get("/api/me")).status_code == 401
        assert (await bob.post("/api/login", json={"username": "bob", "password": secret})).status_code == 401
        await administrator(bob, username="bob", password=replacement)

        assert (await bob.delete("/api/settings/users/account:bob")).status_code == 409
        assert (await admin.delete("/api/settings/users/account:bob")).status_code == 200
        assert (await bob.get("/api/me")).status_code == 401
        assert (await bob.post("/api/login", json={"username": "bob", "password": replacement})).status_code == 401
        listed, = [user for user in (await admin.get("/api/settings/users")).json()["users"] if user["id"] == "account:bob"]
        assert not listed["enabled"]


async def test_only_username_accounts_are_edited_and_only_while_password_sign_in_is_on(product):
    runtime, gateway, browser = product
    async with browser() as admin, browser() as alice:
        await sign_in(alice, gateway)
        runtime.product.settings.moyai_gateway_login = False
        await administrator(admin)
        edit = await admin.patch("/api/settings/users/" + ACCOUNT, json={"password": "a first private password"})
        assert edit.status_code == 409
        runtime.product.settings.password_login_enabled = False
        assert not (await alice.get("/api/auth/config")).json()["password_enabled"]
        assert (await alice.post("/api/login", json={"username": "bob", "password": "a first private password"})).status_code == 403


async def test_a_gateway_that_states_the_persons_role_decides_it_at_every_sign_in(product):
    _, gateway, browser = product

    async def role(stated: str | None) -> str:
        gateway.user_role = stated
        async with browser() as alice:
            await sign_in(alice, gateway)
            return (await alice.get("/api/me")).json()["user"]["role"]

    assert await role("proxy_admin") == "admin"
    assert await role(None) == "admin"
    assert await role("internal_user") == "member"
    gateway.user_role = "proxy_admin"
    async with browser() as alice:
        await sign_in(alice, gateway)
        activity = (await alice.get("/api/settings/users")).json()["activity"]
    assert [(entry["previous_role"], entry["role"], entry["actor"]) for entry in activity] == [
        ("member", "admin", "LiteLLM Gateway"), ("admin", "member", "LiteLLM Gateway"),
        ("member", "admin", "LiteLLM Gateway"),
    ]


async def test_the_person_is_shown_under_the_name_or_email_the_gateway_states(product):
    _, gateway, browser = product

    async def shown(**profile: str | None) -> dict:
        gateway.profile = profile
        async with browser() as alice:
            await sign_in(alice, gateway)
            return (await alice.get("/api/me")).json()["user"]

    assert await shown(user_alias=" Alice\nLiddell ", user_email="alice@example.com") == {
        "id": ACCOUNT, "name": "Alice Liddell", "role": "member", "individual": True,
    }
    assert (await shown(user_alias=" ", user_email="alice@example.com"))["name"] == "alice@example.com"
    assert (await shown(user_alias=None, user_email=None))["name"] == "alice"


async def test_delegated_login_is_bound_to_the_current_team_and_ends_at_logout(product):
    from moyai.gateway_login import authorize_request

    runtime, gateway, browser = product
    async with browser() as alice, browser() as another:
        await sign_in(alice, gateway)
        connection, = (await alice.get("/api/connections")).json()
        original = connection["id"]
        assert connection["policy"]["gateway_login"] and not connection["shared"]
        assert not (await alice.get("/api/connections", params={"shared": "true"})).json()
        await sign_in(another, gateway)
        assert (await another.get("/api/connections")).json()[0]["id"] == original
        assert (await alice.get("/api/me")).status_code == 200
        resource = httpx.Request("GET", GATEWAY + "/v1/agents")
        assert await authorize_request(resource, runtime.database, ACCOUNT, connection_id=original)
        opened = resource.headers["Authorization"]
        assert opened.startswith("DPoP ")
        with pytest.raises(PermissionError):
            await authorize_request(httpx.Request("GET", MOYAI + "/v1/agents"), runtime.database, ACCOUNT, connection_id=original)
        gateway.team_id = "team-b"
        await sign_in(another, gateway)
        current, = (await another.get("/api/connections")).json()
        assert current["id"] != original
        assert (await alice.get("/api/me")).status_code == 401
        with pytest.raises(PermissionError):
            await authorize_request(resource, runtime.database, ACCOUNT, connection_id=original)
        another.headers["X-CSRF-Token"] = (await another.get("/api/me")).json()["csrf"]
        assert (await another.post("/api/logout")).status_code == 200
        with pytest.raises(PermissionError):
            await authorize_request(resource, runtime.database, ACCOUNT, connection_id=current["id"])


async def test_concurrent_starts_share_registration_but_each_has_its_own_flow(product):
    _, gateway, browser = product
    async with browser() as first, browser() as second:
        results = await asyncio.gather(*(client.post("/api/auth/litellm/start") for client in (first, second)))
        assert [response.status_code for response in results] == [200, 200]
        queries = [parse_qs(urlsplit(response.json()["url"]).query) for response in results]
        assert gateway.registered == [[CALLBACK]]
        assert queries[0]["client_id"] == queries[1]["client_id"]
        for name in ("state", "code_challenge"):
            assert queries[0][name] != queries[1][name]


async def test_preconfigured_start_checks_installation_and_makes_no_gateway_request(product):
    runtime, _, browser = product

    def unexpected(request):
        raise AssertionError(f"Unexpected gateway request to {request.url.path}")

    runtime.database.gateway_login_transport = httpx.MockTransport(unexpected)
    registration = {
        "gateway": GATEWAY, "callback": CALLBACK, "issuer": GATEWAY,
        "authorize": GATEWAY + "/authorize", "client_id": "installed",
    }
    async with browser() as client:
        for mismatch in (
            {"callback": MOYAI + "/wrong"}, {"gateway": "https://other.example"},
            {"authorize": "https://other.example/authorize"},
        ):
            runtime.settings.gateway_login_registration = json.dumps({**registration, **mismatch})
            assert (await client.post("/api/auth/litellm/start")).status_code == 503
        runtime.settings.gateway_login_registration = json.dumps(registration)
        await runtime.database.gateway_login_client.warm(runtime.database, CALLBACK)
        response = await client.post("/api/auth/litellm/start")
        assert response.status_code == 200
        assert parse_qs(urlsplit(response.json()["url"]).query)["client_id"] == ["installed"]


async def test_failed_warmup_retries_and_pool_discards_gateway_cookies(product):
    runtime, gateway, browser = product
    paths = []

    def upstream(request):
        assert "cookie" not in request.headers
        paths.append(request.url.path)
        if len(paths) == 1:
            return httpx.Response(503)
        response = gateway(request)
        response.headers["set-cookie"] = "gateway_session=personal; Path=/; Secure"
        return response

    runtime.database.gateway_login_transport = httpx.MockTransport(upstream)
    await runtime.database.gateway_login_client.warm(runtime.database, CALLBACK)
    async with browser() as client:
        assert (await sign_in(client, gateway)).headers["location"] == "/"
    assert paths == ["/.well-known/litellm-cli-auth", "/.well-known/litellm-cli-auth", "/register", "/token"]


async def test_a_gateway_sign_in_is_a_person_wherever_one_is_asked_for(product):
    from moyai.models import Session

    runtime, gateway, browser = product
    async with browser() as alice, browser() as root:
        await sign_in(alice, gateway)
        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        await gateway_administrator(root, gateway)
        learning = await alice.put("/api/product/skill-learning/personal", json={"enabled": True, "revision": 0})
        assert learning.status_code == 200 and learning.json()["personal"]["can_manage"], learning.text
        assert (await root.get("/api/product/skill-learning")).json()["organization"]["can_manage"]
        assert (await alice.get("/api/connections/slack/personal")).json()["available"]
    person = await runtime.product_identity.current(ACCOUNT)
    assert (person.individual, person.email) == (True, "")  # No email is kept, so no email domain can be asked for.
    own_chat = Session(surface="web", visibility="private", owner_id=ACCOUNT)
    assert runtime.product_skill_learning._scope(person, own_chat) == ACCOUNT
    async with runtime.database.sessions.begin() as db:
        turn = SimpleNamespace(product_grant=person.grant, surface="web")
        assert (await runtime.product_automations.management_principal(db, turn)).id == ACCOUNT
    assert runtime.product_connections.connectors.slack_sender_name({"active_user_id": ACCOUNT}) == "alice"


async def test_a_gateway_person_is_found_and_shown_by_their_gateway_user_id(product):
    from sqlalchemy import text

    from moyai.models import ChatMembership, User

    runtime, gateway, browser = product
    root_id, rita_id = (ACCOUNT.removesuffix("alice") + name for name in ("root", "rita@example.com"))
    async with browser() as alice, browser() as root, browser() as rita:
        await sign_in(alice, gateway)
        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        gateway.profile = {"user_alias": "Boss"}
        await gateway_administrator(root, gateway)
        bot = (await alice.post("/api/bots", json={"name": "Helper", "request_key": "bot"})).json()["bot"]["id"]
        other = (await root.post("/api/bots", json={"name": "Other", "request_key": "other"})).json()["bot"]["id"]
        asking = {"revision": 0, "action": "request"}
        assert (await root.put(f"/api/bots/{bot}/access-request", json=asking)).status_code == 200
        peer = await root.put(f"/api/bots/{other}/peer-requests/{bot}", json={**asking, "acknowledge_audience": True})
        assert peer.status_code == 200, peer.text
        for requests in ("access-requests", "peer-access-requests"):
            listed = (await alice.get(f"/api/bots/{bot}/{requests}")).json()["items"]
            assert [(item["requester_name"], item["requester_username"]) for item in listed] == [("Boss", "root")]

        async def share(name: str) -> httpx.Response:
            revision = (await alice.get(f"/api/bots/{bot}/sharing")).json()["revision"]
            return await alice.put(f"/api/bots/{bot}/members", json={
                "revision": revision, "username": name, "acknowledge_history": True, "permissions": {"can_use": True},
            })

        shared = (await share(" ROOT ")).json()
        assert shared["member_lookup"] == "gateway_user_id"
        assert [(member["user_id"], member["name"], member["username"]) for member in shared["members"]] == [
            (ACCOUNT, "alice", "alice"), (root_id, "Boss", "root"),
        ]
        assigned = await alice.post(f"/api/bots/{bot}/tasks", json={
            "title": "Assigned", "request_key": "task", "assignee": {"username": "root"},
        })
        assert assigned.json()["assignee"]["user_id"] == root_id, assigned.text
        assert (await alice.get(f"/api/bots/{bot}/tasks")).json()["board"]["assignee_lookup"] == "gateway_user_id"

        # A person can change the name the gateway states, so it finds nobody. Their gateway user ID does, even
        # when an earlier Google sign-in left an account behind with that address, and an ID that ends the same
        # way: that one can no longer sign in.
        gateway.user_id, gateway.profile = "rita@example.com", {"user_alias": "Margarita"}
        await sign_in(rita, gateway)
        earlier = "google:" + "x" * 66 + "rita@example.com"
        async with runtime.database.engine.begin() as db:
            await db.execute(text(f"INSERT INTO moyai.users VALUES ('{earlier}','google','rita@example.com','Rita',NULL,'c','u')"))
        assert (await share("Margarita")).status_code == 422
        members = (await share("Rita@Example.com")).json()["members"]
        assert (rita_id, "Margarita", "rita@example.com") in [(m["user_id"], m["name"], m["username"]) for m in members]

        # Sharing a chat shows the same ID under a name and finds a person by it, or by part of the name beside it.
        chat = (await alice.post("/api/sessions", json={"visibility": "restricted"})).json()["id"]
        for typed in ("ROOT", "bos"):
            found, = (await alice.get(f"/api/sessions/{chat}/sharing/people", params={"q": typed})).json()
            assert (found["id"], found["name"], found["username"]) == (root_id, "Boss", "root")
        invited = await alice.put(f"/api/sessions/{chat}/sharing", json={"user_id": root_id, "revision": 0, "role": "viewer"})
        assert [(m["name"], m["username"]) for m in invited.json()["members"]] == [("alice", "alice"), ("Boss", "root")]
        # Someone invited before the gateway signed people in, or whose account is gone, stays on the list by name
        # with nothing to find them by.
        async with runtime.database.sessions.begin() as db:
            db.add_all(User(id=account, username=name, display_name=name, password="!")
                       for account, name in ((earlier, "Rita"), ("deleted", "Gone")))
            await db.flush()
            db.add_all(ChatMembership(session_id=chat, user_id=account, role="viewer", revision=1)
                       for account in (earlier, "deleted"))
        listed = (await alice.get(f"/api/sessions/{chat}/sharing")).json()["members"]
        assert {("Rita", ""), ("Gone", "")} <= {(m["name"], m["username"]) for m in listed}
        gateway.profile = {}  # With no name of their own a person is listed under their user ID, here an address,
        await sign_in(rita, gateway)  # and part of an address finds nobody.
        assert (await alice.get(f"/api/sessions/{chat}/sharing/people", params={"q": "@example"})).json() == []
        # Two gateway user IDs that read the same cannot be told apart when typed, so neither is found.
        async with runtime.database.engine.begin() as db:
            await db.execute(text(f"INSERT INTO moyai.users VALUES ('{root_id} ','litellm','','Twin',NULL,'c','u')"))
        assert (await share("root")).status_code == 422

    # A list shows an ID only under an account this deployment's sign-in made, and nothing under one another
    # sign-in made, so the ID shown for one person never leads to another.
    async with runtime.database.sessions() as db:
        for gateway_signs_in, shown in ((True, {rita_id: "rita@example.com", earlier: ""}),
                                        (False, {rita_id: "", earlier: "rita@example.com"})):
            runtime.product.settings.moyai_gateway_login = gateway_signs_in
            profiles = await runtime.product.identity.account_profiles(db, [rita_id, earlier])
            assert {account: profile.locator for account, profile in profiles.items()} == shown


@pytest.mark.parametrize("product", [1], indirect=True, ids=["one-database-connection"])
async def test_a_gateway_sign_in_uses_the_models_litellm_gives_that_person(product, monkeypatch):
    from moyai import gateway_login

    runtime, gateway, browser = product
    runtime.settings.model_catalog = "openai/gpt-6-astra-ultrafast"
    enabled = ["openai/gpt-6-astra", "openai/gpt-6-astra-ultrafast"]

    async def chat(person: httpx.AsyncClient, model: str, visibility: str = "private") -> httpx.Response:
        return await person.post("/api/sessions", json={"model": model, "visibility": visibility})

    async with browser() as alice, browser() as admin:
        runtime.product.settings.moyai_gateway_login = False
        await administrator(admin)  # Someone with no gateway sign-in: the enabled models, on the deployment key.
        other = (await admin.get("/api/me")).json()
        assert other["models"] == enabled and (await chat(admin, "team-model")).status_code == 422
        assert not await runtime.database.model_allowed(other["user"]["id"], "team-model")
        unsigned = httpx.Request("POST", GATEWAY + "/v1/responses")
        assert not await gateway_login.authorize_request(unsigned, runtime.database, other["user"]["id"])

        runtime.product.settings.moyai_gateway_login = True
        await sign_in(alice, gateway)
        me = (await alice.get("/api/me")).json()
        assert (me["models"], me["default_model"]) == (enabled, "openai/gpt-6-astra")  # The gateway has never answered.
        gateway.models = ["team-model", "openai/*", "openai/gpt-6-astra", "other-model"]
        me = (await alice.get("/api/me")).json()
        assert me["models"] == ["team-model", "openai/gpt-6-astra", "other-model", "openai/gpt-6-astra-ultrafast"]
        assert me["default_model"] == "openai/gpt-6-astra"
        gateway.models = ["team-model", "other-model"]
        assert (await alice.get("/api/me")).json()["models"] == me["models"]  # Kept for five minutes.
        monkeypatch.setattr(gateway_login, "MODELS_SECONDS", -1)
        me = (await alice.get("/api/me")).json()
        assert (me["models"], me["default_model"]) == (["team-model", "other-model"], "team-model")
        gateway.models = None  # The gateway cannot answer: the last list it gave is still offered.
        assert (await alice.get("/api/me")).json()["models"] == ["team-model", "other-model"]

        # Every surface asks one rule, and LiteLLM decides each call she makes.
        assert await runtime.database.model_allowed(ACCOUNT, "team-model")
        alice.headers["X-CSRF-Token"] = me["csrf"]
        assert (await chat(alice, "team-model")).status_code == 200
        shared = await chat(alice, "team-model", "shared")
        assert shared.status_code == 200, shared.text
        assert (await chat(alice, "m" * 201)).status_code == 422

        async def send(key: str, **body: str) -> int:
            return (await alice.post(
                f"/api/sessions/{shared.json()['id']}/messages", json={"prompt": "Hello", "request_key": key, **body},
            )).status_code

        assert await send("one") == 202
        assert await send("two", model="other-model") == 202


async def test_a_gateway_sign_in_lists_its_mcp_tools_in_settings(product, monkeypatch):
    from moyai.gateway import GatewayClient

    _, gateway, browser = product
    calls = []

    async def request(self, method, path, **kwargs):
        calls.append((method, path))
        return httpx.Response(200, json={"tools": [
            {"name": "search_issues", "description": "Find issues.", "inputSchema": {}, "mcp_info": {
                "server_name": "linear_mcp", "server_id": "server-1", "alias": "Linear",
            }},
            {"name": "create_issue", "inputSchema": {}, "mcp_info": {
                "server_name": "notion_mcp", "server_id": "server-2", "alias": None,
            }},
            {"name": "lookup", "inputSchema": {}},
        ]})

    monkeypatch.setattr(GatewayClient, "request", request)
    async with browser() as alice:
        await sign_in(alice, gateway)
        connection, = (await alice.get("/api/connections")).json()
        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        checked = await alice.post(f"/api/connections/{connection['id']}/check")
    assert checked.status_code == 200, checked.text
    assert checked.json() == {"tool_count": 3, "tools": [
        {"name": "search_issues", "description": "Find issues.", "server": "Linear"},
        {"name": "create_issue", "description": None, "server": "notion_mcp"},
        {"name": "lookup", "description": None, "server": None},
    ]}
    assert calls == [("GET", "/mcp-rest/tools/list")]


async def test_the_gateway_people_sign_in_through_is_the_only_gateway_and_the_only_source_of_mcp_servers(product, monkeypatch):
    from contextlib import asynccontextmanager
    from types import SimpleNamespace

    from moyai.connection_guidance import ConnectionGuide
    from moyai.gateway import GatewayClient, gateway_rows
    from moyai.gateway_config import GatewayCapability, GatewayDiscovery
    from moyai.models import Connection

    runtime, gateway, browser = product
    listed = []

    async def discover(self):
        return GatewayDiscovery(skills=GatewayCapability(status="disabled"), mcp=GatewayCapability(status="ready", count=1))

    @asynccontextmanager
    async def toolset(endpoint, credential, *_args, **_kwargs):
        listed.append((endpoint.url, credential))

        async def list_tools():
            return [SimpleNamespace(name="search_issues", description="Find issues. key=sk-personal", annotations=None)]
        yield SimpleNamespace(list_tools=list_tools)

    monkeypatch.setattr(GatewayClient, "discover", discover)
    monkeypatch.setattr("moyai.api.remote_mcp_toolset", toolset)
    key_gateway = {
        "name": "Key gateway", "kind": "litellm", "credential": "sk-personal", "read_only": False,
        "policy": {"gateway": {"url": "https://keys.example.com/v1", "skills": False}},
    }
    by_address = {"name": "By address", "kind": "mcp", "credential": "", "policy": {"mcp": {"url": "https://mcp.example.com/mcp"}}}

    async def usable(owner: str, connection: str) -> bool:
        async with runtime.database.sessions() as db:
            try:
                return [grant.id for grant in await runtime.database.native_grants(db, owner, [connection])] == [connection]
            except HTTPException as refused:
                assert (refused.status_code, refused.detail) == (403, "A selected connection is no longer available.")
                return False

    # A deployment where nobody signs in through the gateway: a person adds a gateway by key and an MCP server by address.
    runtime.product.settings.moyai_gateway_login = runtime.settings.gateway_login = False
    by_key = httpx.ASGITransport(app=create_app(runtime, run_dispatcher=False))
    async with httpx.AsyncClient(transport=by_key, base_url=MOYAI, headers={"Origin": MOYAI}) as person:
        await administrator(person)
        owner, made = (await person.get("/api/me")).json()["user"]["id"], {}
        for body in (key_gateway, by_address, {**by_address, "name": "Shared", "shared": True}):
            created = await person.post("/api/connections", json=body)
            assert created.status_code == 200, created.text
            made[body["name"]] = created.json()["id"]
        checked = await person.post(f"/api/connections/{made['Key gateway']}/check")
        assert (await person.put(f"/api/connections/{made['Key gateway']}", json={**key_gateway, "name": "Renamed"})).status_code == 200
        assert sorted(row["name"] for row in (await person.get("/api/connections")).json()) == ["By address", "Renamed", "Shared"]
    assert checked.status_code == 200, checked.text
    assert listed == [("https://keys.example.com/mcp", "sk-personal")]
    assert "sk-personal" not in checked.text
    assert [(tool["name"], tool["server"]) for tool in checked.json()["tools"]] == [("search_issues", None)]
    assert [await usable(owner, connection) for connection in made.values()] == [True, True, True]
    assert [row.id for row in await gateway_rows(runtime.database, owner)] == [made["Key gateway"]]

    # Where people do, that sign-in is the only gateway and the only source of MCP servers. What was added before,
    # their own or shared with them, is set aside, and nobody adds or changes anything, an administrator included.
    runtime.product.settings.moyai_gateway_login = runtime.settings.gateway_login = True
    gateway.user_role = "proxy_admin"
    async with browser() as alice:
        await sign_in(alice, gateway)
        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        async with runtime.database.sessions.begin() as db:
            for name in ("Key gateway", "By address"):
                (await db.get(Connection, made[name])).owner_id = ACCOUNT
        signed_in, = (await alice.get("/api/connections")).json()
        refusals = [
            await alice.post("/api/connections", json=key_gateway), await alice.post("/api/connections", json=by_address),
            await alice.put(f"/api/connections/{made['Key gateway']}", json=key_gateway),
            await alice.put(f"/api/connections/{made['By address']}", json=by_address),
            await alice.put(f"/api/connections/{signed_in['id']}", json={**key_gateway, "name": "Mine"}),
        ]
        # Its tools are not read for proactive checks either, so the address it was added by is not called.
        attention = await alice.post(f"/api/connections/{made['By address']}/attention/tools")
        # What the agent tells the person they have is the same list, not a failure over what was set aside.
        chat = (await alice.post("/api/sessions", json={"visibility": "private"})).json()["id"]
        sent = await alice.post(f"/api/sessions/{chat}/messages", json={"prompt": "What can I use?", "request_key": "one"})
        assert sent.status_code == 202, sent.text
        drain, runtime.database.product_drain = runtime.database.product_drain, None
        turn = await runtime.database.claim_next()
        runtime.database.product_drain = drain
        scope = (await runtime.database.admission.prepare(turn.id)).scope
        told = await ConnectionGuide(runtime.database).read(scope, scope.root_run_id)
    assert (attention.status_code, attention.json()) == (403, {"detail": "A selected connection is no longer available."})
    assert [(connection.label, connection.provider) for connection in told.connections] == [("LiteLLM Gateway", "litellm")]
    assert signed_in["name"] == "LiteLLM Gateway" and signed_in["policy"]["gateway_login"]
    one = (
        "This workspace uses the one LiteLLM Gateway people sign in through. "
        "Its MCP servers are added on the gateway; nothing is connected or changed here."
    )
    assert [(refused.status_code, refused.json()["detail"]) for refused in refusals] == [(403, one)] * 4 + [
        (409, "Manage this connection by signing in or out of LiteLLM Gateway."),
    ]
    assert [await usable(ACCOUNT, connection) for connection in (*made.values(), signed_in["id"])] == [False, False, False, True]
    assert [row.id for row in await gateway_rows(runtime.database, ACCOUNT)] == [signed_in["id"]]

    # Under Cloudflare Access nobody signs in through the gateway, so what people connected still counts.
    runtime.product.settings.cloudflare_access_login = True
    assert [await usable(ACCOUNT, connection) for connection in made.values()] == [True, True, True]
    runtime.product.settings.cloudflare_access_login = False
    # Nothing was removed: a deployment that stops signing people in through the gateway has them back.
    runtime.product.settings.moyai_gateway_login = False
    assert [await usable(ACCOUNT, connection) for connection in made.values()] == [True, True, True]
    assert made["Key gateway"] in [row.id for row in await gateway_rows(runtime.database, ACCOUNT)]


async def test_your_dot_is_not_offered_where_people_sign_in_through_the_gateway(product):
    runtime, gateway, browser = product
    async with browser() as alice:
        await sign_in(alice, gateway)
        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        answers = [
            await alice.get("/api/dot"), await alice.post("/api/dot"), await alice.get("/api/dot/items"),
            await alice.get("/api/dot/activity"), await alice.get("/api/dot/notifications"),
        ]
    assert [(answer.status_code, answer.json()) for answer in answers] == [(404, {"detail": "Your Dot is off for now."})] * 5

    runtime.product.settings.moyai_gateway_login = False
    async with browser() as admin:
        await administrator(admin)
        reached = await admin.get("/api/dot")  # The shared workspace password is nobody's own sign-in, so Dot itself answers.
        assert (reached.status_code, reached.json()) == (403, {"detail": "Your Dot requires an individual sign-in."})


ALICE, BOB = "slack:TTEST0001:UALICE001", "slack:TTEST0001:UBOB00001"
BOBS_ACCOUNT = ACCOUNT.removesuffix("alice") + "bob"


async def slack_message(
    runtime, stamp: str = "", text: str = "<@UBOT00001> hello", *, user: str = "UALICE001", refusal: Exception | None = None,
    inbox: bool = True, posted: Callable[[str], Awaitable[None]] | None = None, **event,
) -> list[str]:
    """One Slack event through the bot's inbox, or with no stamp only what is waiting there to come back.

    The answer is the sign-in link of every private reply the bot posted. What is given as posted happens as one is.
    """
    asked: list[dict] = []

    async def slack_api(method, url, **request):
        if refusal and url.endswith("chat.postEphemeral"):
            raise refusal
        asked.append({"url": url, **request.get("json", {})})
        if posted and url.endswith("chat.postEphemeral"):
            await posted(request["json"]["text"].partition("|")[0].removeprefix("<"))
        return {"ok": True, "messages": [], "ts": stamp, "channel": "CTEST0001"}

    event = {
        "type": "app_mention" if "UBOT00001" in text else "message", "channel": "CTEST0001", "user": user, "ts": stamp,
        "text": text, **event,
    }
    runtime.product_slack.connectors.request = slack_api
    payload = {"type": "event_callback", "team_id": "TTEST0001", "event_id": f"event-{stamp}-{event['type']}", "event": event}
    saved = runtime.product_slack.inbox
    if not inbox:
        await runtime.product_slack.receive_payload(payload)
    elif stamp:
        await asyncio.to_thread(saved.enqueue, "event:TTEST0001:" + payload["event_id"], saved.envelope(payload, dot=False))
    while inbox and await saved.drain_one():
        pass
    unfinished = "SELECT id,status,detail FROM coordinator_hooks WHERE status!='done' AND detail NOT LIKE 'slack:%'"
    assert await asyncio.to_thread(runtime.product.store_proxy.rows, unfinished) == []  # Each event was handled, or waits for its sender.
    private = [request for request in asked if request["url"] == "https://slack.com/api/chat.postEphemeral"]
    assert not any("/users." in request["url"] for request in asked)  # No sender is looked up in Slack.
    assert all((reply["channel"], reply["user"], reply.get("thread_ts")) == (event["channel"], user, event.get("thread_ts")) for reply in private)
    return [reply["text"].partition("|")[0].removeprefix("<") for reply in private]


async def sign_in_from(client: httpx.AsyncClient, gateway: Gateway, link: str, user_id: str) -> str:
    """Press the button on the link's page as this gateway user. The answer is the page the sign-in ends on."""
    started = await client.post(link)
    assert started.status_code == 303 and started.headers["location"].startswith(GATEWAY + "/authorize?")
    query = {key: values[0] for key, values in parse_qs(urlsplit(started.headers["location"]).query).items()}
    gateway.challenge, gateway.user_id = query["code_challenge"], user_id
    try:
        ended = await client.get("/auth/litellm/callback", params={"code": "code-1", "state": query["state"]})
    finally:
        gateway.user_id = "alice"
    assert ended.status_code == 200 and any("__Host-moyai_gateway_login" in cookie and "Max-Age=0" in cookie for cookie in ended.headers.get_list("set-cookie"))
    return ended.text


async def credential_runs_out(runtime, account: str, at: float = 0) -> None:
    """The gateway sign-in Moyai keeps for this account is due for renewal, unless it is given a later time."""
    async with runtime.database.sessions.begin() as db:
        credential = await db.get(GatewayCredential, account)
        credential.encrypted = runtime.security.seal({**json.loads(runtime.security.unseal(credential.encrypted)), "expires_at": at})


async def test_a_slack_sender_signs_in_once_from_the_bots_link_and_then_spends_as_that_account(product):
    from moyai import gateway_login

    runtime, gateway, browser = product
    settings, identity, store = runtime.product.settings, runtime.product.identity, runtime.product.store_proxy
    settings.slack_bot_enabled, settings.slack_session_users, settings.slack_signing_secret = True, "*", "local-slack-signature"
    settings.slack_thread_chat_enabled = settings.slack_dm_enabled = True
    assert not settings.slack_identity_linking_enabled  # No Slack profile is read where the gateway signs everyone in.
    await asyncio.to_thread(runtime.product_slack.connectors.save, "slack", {"access_token": "synthetic-user-token", "bot": {
        "access_token": "synthetic-bot-token", "bot_user_id": "UBOT00001", "app_id": "ADEV00001",
        "team": {"id": "TTEST0001"}, "scope": "chat:write",
    }}, "Local Slack")
    connected, ended = "is now you in Moyai", "expired or was already used"
    T = str(int(time.time()))  # A Slack message is stamped with its time, and a link is offered while it is a recent one.
    CAROL = ALICE + "2"  # Someone whose Slack ID starts with Alice's is still someone else.

    async def turns() -> list[Turn]:
        async with runtime.database.sessions() as db:
            return list(await db.scalars(select(Turn).order_by(Turn.created_at)))

    async def person(sender: str = ALICE) -> str | None:
        async with runtime.database.sessions() as db:
            return await identity.personal_memory_owner(db, sender)

    async def payer_of_bobs_next_message(stamp: str) -> str | None:
        before = len(await turns())
        assert await slack_message(runtime, stamp, user="UBOB00001", thread_ts=T + ".001") == []
        *earlier, turn = await turns()
        assert len(earlier) == before and turn.actor_id == BOB
        assert turn.tool_ownership is None  # Only a chat shared on the web lends anyone's tools.
        return turn.billing_payer_id

    def model_call() -> httpx.Request:
        return httpx.Request("POST", GATEWAY + "/v1/responses")

    async def waiting(sender: str = ALICE) -> int:
        """How many of this sender's messages the inbox holds until the link they were shown runs out."""
        held = "SELECT COUNT(*) AS held FROM coordinator_hooks WHERE status='held' AND retry_at BETWEEN ? AND ? AND detail LIKE ?"
        return (await asyncio.to_thread(store.rows, held, (int(T) + 599, int(T) + 601, sender + " %")))[0]["held"]

    # Someone who has not signed in is not answered yet: the bot shows them, and only them, where to sign in, and
    # their message waits in the inbox for as long as the link lasts.
    # A private reply Slack turns down is given up on, and nothing waits for a link its sender never saw.
    assert await slack_message(runtime, T + ".0001", refusal=ConnectorError("user_not_in_channel", rejected=True)) == []
    assert await waiting() == 0
    carols = {"user": "UALICE0012", "channel": "DTEST0002", "channel_type": "im"}
    assert len(await slack_message(runtime, T + ".0002", "hello", **carols)) == 1 and await waiting(CAROL) == 1
    (link,) = await slack_message(runtime, T + ".001")
    assert link.startswith(MOYAI + "/auth/litellm/chat?link=") and await turns() == [] and await person() is None
    assert await waiting() == 1
    # Slack also delivers that mention as a plain message; the link goes out once.
    assert await slack_message(runtime, T + ".001", type="message") == []
    # A private reply Slack never took makes the inbox bring the message back.
    with pytest.raises(ConnectorError):
        await slack_message(runtime, T + ".0012", refusal=ConnectorError("Slack did not answer."), inbox=False)
    # What a Slack profile's email once said about the sender no longer decides anything.
    await asyncio.to_thread(store.execute, "UPDATE users SET link_status='review',profile_conflict=1 WHERE id=?", (ALICE,))
    assert len(await slack_message(runtime, T + ".002", thread_ts=T + ".001")) == 1
    assert len(await slack_message(runtime, T + ".003", "hello", channel="DTEST0001", channel_type="im")) == 1
    # Only their first message waits. One that reaches the bot after a link would have run out gets no link.
    assert await waiting() == 1 and await slack_message(runtime, f"{int(T) - 601}.001") == []
    with pytest.raises(PermissionError):  # And nothing of theirs could run on the deployment key.
        await gateway_login.authorize_request(model_call(), runtime.database, ALICE)

    async with browser() as alice, browser() as bob, browser() as carol, browser() as admin:
        # The page names the Slack account, and only its button, pressed on this site, starts the sign-in.
        # It names the account by its member ID and shows nothing the sender chooses, such as their name.
        page = await alice.get(link)
        assert page.status_code == 200 and "<p>Sign in with LiteLLM Gateway to make the Slack account UALICE001 you in Moyai." in page.text
        assert "set-cookie" not in page.headers
        assert (await alice.post(link, headers={"Origin": "https://elsewhere.example"})).status_code == 403
        landed = await sign_in_from(alice, gateway, link, "alice")
        assert connected in landed and "The Slack account UALICE001 is now you" in landed and "is answering the message you sent" in landed
        assert (await alice.get("/api/me")).json()["user"]["id"] == ACCOUNT and await person() == ACCOUNT
        # An account an earlier gateway made is set aside, and with it the Slack account's link to it.
        for kind, linked in (("earlier_gateway", None), ("litellm", ACCOUNT)):
            await asyncio.to_thread(store.execute, "UPDATE users SET kind=? WHERE id=?", (kind, ACCOUNT))
            assert await person() == linked
        audit = "SELECT actor_id,target_id,reason,previous_target_id FROM identity_audit WHERE source_id=? ORDER BY id"
        assert await asyncio.to_thread(store.rows, audit, (ALICE,)) == [
            {"actor_id": ACCOUNT, "target_id": ACCOUNT, "reason": "gateway_sign_in", "previous_target_id": ""},
        ]
        gateway.models = ["only-on-the-gateway"]
        assert await runtime.database.model_allowed(ALICE, "only-on-the-gateway")
        assert "only-on-the-gateway" in await gateway_login.models(runtime.database, ALICE)

        # The message that waited is answered without being sent again, and so is every later one: sent by the Slack
        # sender, paid for under the gateway sign-in.
        assert await waiting() == 0 and await slack_message(runtime) == []
        assert await waiting(CAROL) == 1  # Someone else's message goes on waiting for them.
        # Until its sender rewrites or deletes it: then it is not answered later as it was first sent. Slack adding a
        # link preview to it is neither.
        was = {"user": carols["user"], "ts": T + ".0002", "text": "hello"}
        for stamp, held, change in (
            (".0003", 1, {"subtype": "message_changed", "message": was}),
            (".0004", 0, {"subtype": "message_changed", "message": {**was, "text": "goodbye"}}),
            (".0005", 1, {"text": "hello"}),
            (".0006", 0, {"subtype": "message_deleted", "deleted_ts": T + ".0005"}),
        ):
            await slack_message(runtime, T + stamp, **{"type": "message", "previous_message": was, **carols, **change})
            assert await waiting(CAROL) == held
        (turn,) = await turns()
        assert (turn.actor_id, turn.billing_payer_id) == (ALICE, ACCOUNT)
        assert runtime.security.unseal(turn.prompt).decode() == "hello"
        async with runtime.database.sessions.begin() as db:
            payer = ProductGrant(turn.billing_payer_id, turn.billing_payer_version)
            assert (await identity.authorize_admission(db, payer)).id == ACCOUNT
        signed = model_call()
        assert await gateway_login.authorize_request(signed, runtime.database, turn.billing_payer_id)
        assert signed.headers["authorization"].startswith("DPoP ")
        sender = (await identity.current(ALICE)).grant
        await asyncio.to_thread(store.execute, "UPDATE users SET link_status='email_changed',email='a@b.example' WHERE id=?", (ALICE,))
        assert (await identity.current(ALICE)).grant == sender

        # Someone else in that thread is answered only once they have signed in too, and is shown the link only when
        # they ask the bot. A used link does not work again, for them or for anyone.
        assert await slack_message(runtime, T + ".005", "hello", user="UBOB00001", thread_ts=T + ".001") == []
        await asyncio.to_thread(store.execute, "UPDATE users SET linked_user_id=?,link_method='email' WHERE id=?", (ACCOUNT, BOB))
        (bobs,) = await slack_message(runtime, T + ".006", user="UBOB00001", thread_ts=T + ".001")
        assert ended in await sign_in_from(bob, gateway, link, "bob") and await person() == ACCOUNT
        # Their own link replaces what an earlier email match said about them.
        assert connected in await sign_in_from(bob, gateway, bobs, "bob") and await person(BOB) == BOBS_ACCOUNT
        assert (await asyncio.to_thread(store.rows, audit, (BOB,)))[-1]["previous_target_id"] == ACCOUNT
        assert await slack_message(runtime) == [] and len(await turns()) == 2  # Their message that waited is answered too.

        # Who pays for a message in a thread someone else started is the administrator's setting, as on the web:
        # the sender's gateway account, or the account of whoever started the thread.
        assert await payer_of_bobs_next_message(T + ".010") == BOBS_ACCOUNT
        await gateway_administrator(admin, gateway)
        for revision, (mode, payer) in enumerate((("message_sender", BOBS_ACCOUNT), ("session_creator", ACCOUNT))):
            chosen = await admin.put("/api/settings/admin/billing", json={"mode": mode, "revision": revision, "include_tool_access": True})
            assert chosen.status_code == 200, chosen.text
            assert await payer_of_bobs_next_message(f"{T}.01{revision + 1}") == payer

        # Whoever started a thread, or a chat shared on the web, pays for other people's messages there, and in the
        # shared chat lends them tools, only while Moyai holds a gateway sign-in of theirs that the gateway has not refused.
        # Otherwise each message is its sender's.
        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        shared = (await alice.post("/api/sessions", json={"visibility": "shared"})).json()["id"]

        async def payers(stamp: str) -> set[str | None]:
            """Who pays for Bob's next message in the chat Alice shares on the web and in the thread she started."""
            bob.headers["X-CSRF-Token"] = (await bob.get("/api/me")).json()["csrf"]
            sent = await bob.post(f"/api/sessions/{shared}/messages", json={"prompt": "Hello", "request_key": stamp})
            assert sent.status_code == 202, sent.text
            web = next(turn for turn in reversed(await turns()) if turn.actor_id == BOBS_ACCOUNT)
            assert web.tool_ownership == ("message_sender" if web.billing_payer_id == BOBS_ACCOUNT else "session_creator")
            return {web.billing_payer_id, await payer_of_bobs_next_message(stamp)}

        assert await payers(T + ".013") == {ACCOUNT}
        # Moyai learns that the gateway no longer takes her sign-in when her credential next comes up for renewal, as
        # at the model call for a message she pays for. Any other refusal fails that one call and changes nothing.
        assert (await sign_in(alice, gateway)).status_code == 303  # The stand-in gateway renews only the sign-in it gave last.
        await credential_runs_out(runtime, ACCOUNT)
        for stamp, (refusal, payer) in enumerate((({"message": "Too many requests"}, ACCOUNT), (True, BOBS_ACCOUNT)), 4):
            gateway.refuse_token = refusal
            with pytest.raises(PermissionError):
                await gateway_login.authorize_request(model_call(), runtime.database, ACCOUNT)
            assert await payers(f"{T}.01{stamp}") == {payer}
        # The gateway can take a sign-in again, so her next request asks it again. Once it renews, she pays again.
        gateway.refuse_token = False
        assert await gateway_login.authorize_request(model_call(), runtime.database, ACCOUNT)
        assert await payers(T + ".016") == {ACCOUNT}
        # An account an earlier gateway made is set aside, and its sign-in with it: each message is its sender's.
        for stamp, (kind, payer) in enumerate((("earlier_gateway", BOBS_ACCOUNT), ("litellm", ACCOUNT)), 1):
            await asyncio.to_thread(store.execute, "UPDATE users SET kind=? WHERE id=?", (kind, ACCOUNT))
            assert await payers(f"{T}.017{stamp}") == {payer}

        # When the gateway ends someone's sign-in, they are shown a new link instead of an answer that would fail.
        await credential_runs_out(runtime, BOBS_ACCOUNT)
        gateway.refuse_token = True
        (again,) = await slack_message(runtime, T + ".020", user="UBOB00001")
        # A held message whose ten minutes are over is not answered, even though the gateway takes its sender's
        # sign-in again by then and whether or not the inbox has looked since. The link still works, and its page
        # promises no answer. Nor is it any longer the one message held for its sender: their next one is.
        admitted, inbox = len(await turns()), runtime.product_slack.inbox
        await asyncio.to_thread(store.execute, "UPDATE coordinator_hooks SET retry_at=? WHERE status='held' AND detail LIKE ?", (time.time() - 1, BOB + " %"))
        with pytest.raises(HTTPException) as next_one:
            await slack_message(runtime, T + ".0201", user="UBOB00001", inbox=False)
        assert next_one.value.headers["Held-For"] == f"{BOB} {T}.0201"
        gateway.refuse_token = False
        landed = await sign_in_from(bob, gateway, again, "bob")
        assert connected in landed and "Send Moyai your message again" in landed
        assert await slack_message(runtime) == [] and len(await turns()) == admitted
        # Only a message that waits for a sign-in is held. One that meets a rate limit stays in line and is handled later.
        async def busy(*_):
            raise HTTPException(429, "Slack intake is busy.")

        limited = ("event:TTEST0001:limited",)
        await asyncio.to_thread(inbox.enqueue, *limited, inbox.envelope({"type": "event_callback"}, dot=False))
        runtime.product_slack.receive_payload = busy
        await inbox.drain_one()
        del runtime.product_slack.receive_payload
        assert await asyncio.to_thread(store.rows, "SELECT status,detail FROM coordinator_hooks WHERE id=?", limited) == [{"status": "pending", "detail": ""}]
        await asyncio.to_thread(store.execute, "UPDATE coordinator_hooks SET retry_at=0 WHERE id=?", limited)
        assert await slack_message(runtime, T + ".021", user="UBOB00001") == [] and len(await turns()) == admitted + 1
        # The one whose time was over is finished, and what it said is no longer kept.
        over = "SELECT status,payload FROM coordinator_hooks WHERE detail LIKE ?"
        assert await asyncio.to_thread(store.rows, over, (BOB + " %",)) == [{"status": "done", "payload": ""}]
        # A sign-in that lands while a message is still being handled finds nothing held, and the link shown for that
        # message no longer works. The message is not held for it: it is handled again at once and answered.
        async def signs_in(shown: str) -> None:
            assert "Send Moyai your message again" in await sign_in_from(carol, gateway, shown, "carol")

        assert len(await slack_message(runtime, T + ".0007", "hello", posted=signs_in, **carols)) == 1
        assert len(await turns()) == admitted + 2 and (await turns())[-1].actor_id == CAROL

        # Signing out ends the link, and the link that made it stays used.
        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        assert (await alice.post("/api/logout")).status_code == 200
        admitted = len(await turns())
        assert len(await slack_message(runtime, T + ".030")) == 1 and len(await turns()) == admitted and await person() is None
        assert not await runtime.database.model_allowed(ALICE, "only-on-the-gateway")
        assert [row["reason"] for row in await asyncio.to_thread(store.rows, audit, (ALICE,))] == ["gateway_sign_in", "gateway_sign_out"]
        assert ended in await sign_in_from(admin, gateway, link, "root") and await person() is None and await waiting() == 1
        # Whoever started the thread and the shared chat is no longer signed in, so the sender pays in both.
        assert await payers(T + ".031") == {BOBS_ACCOUNT}
        # Only signing in from the link makes a sender that account: an administrator's link for the spend report does not.
        await asyncio.to_thread(store.execute, "UPDATE users SET linked_user_id=?,link_method='manual' WHERE id=?", (ACCOUNT, ALICE))
        assert await person() is None

        # Nothing else starts a sign-in: a changed link, one older than ten minutes, or the sign-in cookie a link leads to.
        old = runtime.security.cipher.encrypt_at_time(json.dumps({"chat_link": {"id": ALICE, "name": "", "audit": 0}}).encode(), int(time.time()) - 601)
        await bob.post((await slack_message(runtime, T + ".032"))[0])
        cookie = next(value for name, value in bob.cookies.items() if "moyai_gateway_login" in name)
        for stale in (link + "x", *(MOYAI + "/auth/litellm/chat?link=" + value for value in (old.decode(), cookie))):
            for opened in (await bob.get(stale), await bob.post(stale)):
                assert opened.status_code == 200 and ended in opened.text and "set-cookie" not in opened.headers


async def test_a_slack_sender_who_signed_in_is_that_person_in_every_slack_feature(product):
    import copy

    from moyai import slack_audience, slack_recipient
    from moyai.reporting.analytics_identity import report_identities

    runtime, gateway, browser = product
    settings, identity, store = runtime.product.settings, runtime.product.identity, runtime.product.store_proxy
    settings.slack_bot_enabled, settings.slack_session_users, settings.slack_signing_secret = True, "*", "local-slack-signature"
    settings.slack_thread_chat_enabled = settings.slack_dm_enabled = True
    slack, connections = runtime.product_slack, runtime.product_connections
    await asyncio.to_thread(slack.connectors.save, "slack", {"access_token": "synthetic-user-token", "bot": {
        "access_token": "synthetic-bot-token", "bot_user_id": "UBOT00001", "app_id": "ADEV00001",
        "team": {"id": "TTEST0001"}, "scope": "chat:write",
    }}, "Local Slack")

    async def refused(request) -> bool:
        with pytest.raises((HTTPException, ConnectorError)) as told:
            await request
        return "sign in from the link" in str(getattr(told.value, "detail", told.value))

    async with browser() as alice, browser() as root:
        await sign_in(alice, gateway)
        await gateway_administrator(root, gateway)
        root_id = ACCOUNT.removesuffix("alice") + "root"
        # Alice signed in from the bot's link in Slack, and from another workspace's. An earlier Slack profile left
        # her address on that account, and Bob's Slack account was once matched to her by email: neither says anything now.
        for sender in (ALICE, BOB):
            await slack.actor("TTEST0001", sender.rpartition(":")[2])
        for sender in (ALICE, elsewhere := "slack:TOTHER001:UALICE009"):
            assert await asyncio.to_thread(store.link_sender_to_gateway, sender, 0, ACCOUNT, "Alice") is not None
        await asyncio.to_thread(store.execute, "UPDATE users SET email='alice@example.com' WHERE id=?", (ALICE,))
        await asyncio.to_thread(store.execute, "UPDATE users SET linked_user_id=?,link_method='email' WHERE id=?", (ACCOUNT, BOB))
        me, boss = await identity.current(ACCOUNT), await identity.current(root_id)
        installed = await asyncio.to_thread(slack.installation)

        # One rule says a Slack sender is a person, for saved credentials and for the workspace's connections.
        async with runtime.database.sessions() as db:
            assert await runtime.product_secrets.execution.equivalent(db, ACCOUNT, ALICE)
            assert not await runtime.product_secrets.execution.equivalent(db, ACCOUNT, BOB)
            assert not await runtime.product_secrets.execution.equivalent(db, root_id, ALICE)
            assert await identity.slack_accounts(db, me) == [elsewhere, ALICE] and await identity.slack_accounts(db, boss) == []
        rules = (connections.identities.same_requester, runtime.product_secrets.credentials.same_requester)
        for rule in rules:
            assert await asyncio.to_thread(rule, ACCOUNT, ALICE) and not await asyncio.to_thread(rule, ACCOUNT, BOB)
            assert not await asyncio.to_thread(rule, root_id, ALICE)
        # Her Slack account's work away from Slack (a sub-agent, a review) still finds the workspace's Slack connection.
        assert await asyncio.to_thread(connections.connectors.personal_slack.owner, ALICE) == ACCOUNT
        async with runtime.database.sessions() as db:
            assert [found.kind for found in await runtime.database.resolve_grants(db, ALICE, ["slack"], surface="automation")] == ["slack"]

        # "DM me" from a web chat goes to the Slack account she signed in from. Someone who never did is told how.
        identities = copy.copy(connections.identities)
        identities.check_requester = lambda *_: None
        assert await identities.requester({"id": "chat", "active_user_id": ACCOUNT}) == {
            "user_id": "UALICE001", "team_id": "TTEST0001", "email": "", "name": "alice",
        }
        assert await refused(identities.requester({"id": "chat", "active_user_id": root_id}))

        # So does continuing a web chat in a Slack DM, and Slack is not asked who has her email.
        slack.connectors.request = None
        assert slack_recipient.enabled(slack)
        assert (await slack_recipient.lookup(slack, SimpleNamespace(id=ACCOUNT, product_grant=me.grant), installed)).id == ALICE
        assert await refused(slack_recipient.lookup(slack, SimpleNamespace(id=root_id, product_grant=boss.grant), installed))

        # On the web she is in the audience of a channel chat her Slack account can read; Boss is not.
        binding = SimpleNamespace(connection_authority=installed["authority"], team_id="TTEST0001", channel_id="CTEST0001")
        async with runtime.database.sessions.begin() as db:
            audience = await slack_audience.audience_context(slack, db, binding, SimpleNamespace(product_grant=me.grant))
            assert audience.users == ("UALICE001",)
            assert await slack_audience.audience_context(slack, db, binding, SimpleNamespace(product_grant=boss.grant)) is False

        # Usage reports count her Slack messages as hers.
        assert (await report_identities(runtime)).canonical_ids[ALICE] == ACCOUNT

        # Two Slack accounts of hers in one workspace cannot be told apart, so nothing is sent to either.
        assert await asyncio.to_thread(store.link_sender_to_gateway, BOB, 0, ACCOUNT, "Bob") is not None
        assert await refused(identities.requester({"id": "chat", "active_user_id": ACCOUNT}))
        assert await refused(slack_recipient.lookup(slack, SimpleNamespace(id=ACCOUNT, product_grant=me.grant), installed))

        # None of it holds for an account an earlier gateway made, or once the gateway no longer signs everyone in.
        for kind, gateway_signs_in in (("earlier_gateway", True), ("litellm", False)):
            await asyncio.to_thread(store.execute, "UPDATE users SET kind=? WHERE id=?", (kind, ACCOUNT))
            settings.moyai_gateway_login = gateway_signs_in
            assert not any([await asyncio.to_thread(rule, ACCOUNT, ALICE) for rule in rules])
            async with runtime.database.sessions() as db:
                assert not await runtime.product_secrets.execution.equivalent(db, ACCOUNT, ALICE)


async def test_a_teams_sender_signs_in_once_from_the_bots_link_and_is_then_that_account(product, monkeypatch):
    from moyai import gateway_login

    runtime, gateway, browser = product
    database, teams, settings = runtime.database, runtime.database.bot_teams, runtime.product.settings
    channel, sent, *_ = recorded_channel(monkeypatch)
    monkeypatch.setattr(teams, "adapter", lambda app: channel)
    alices, bobs = "ABCDEF33-3333-3333-3333-333333333333", "44444444-4444-4444-4444-444444444444"
    shown = f"Teams account {alices.lower()}"  # The page names the account by its directory ID, never by the name its sender chose.
    asked = 0

    async def teams_message(sender: str | None = None, kind: str = "", **how) -> str:
        """One Teams message through the bot's intake, or with no chat only the messages that waited.

        The answer is what the bot replied instead of starting work.
        """
        nonlocal asked
        asked += 1
        before = len(sent)
        if kind:
            assert (await teams.receive(bot["id"], "Bearer token", activity(identity=str(asked), sender=sender, kind=kind, **how))).accepted
        await teams.pump()
        return "".join(sent[before:])

    def link_in(reply: str) -> str:
        return reply.partition("](")[2].partition(")")[0]

    async def links_run_out() -> None:
        """Every message that waits becomes older than a link lasts."""
        sent_at, unread = datetime.now(UTC) - timedelta(minutes=11), update(BotTeamsMessage).where(BotTeamsMessage.status.in_(["received", "held"]))
        async with database.sessions.begin() as db:
            await db.execute(unread.where(BotTeamsMessage.status == "held").values(next_attempt=(sent_at + timedelta(minutes=10)).isoformat()))
            await db.execute(unread.values(created_at=sent_at.isoformat()))

    async def turns() -> list[Turn]:
        async with database.sessions() as db:
            return list(await db.scalars(select(Turn).order_by(Turn.created_at)))

    async with browser() as alice, browser() as bob, browser() as admin:
        assert (await sign_in(alice, gateway)).status_code == 303
        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        bot = (await alice.post("/api/bots", json={"request_key": "teams", "name": "Release helper"})).json()["bot"]
        # Teams needs no Microsoft sign-in here, which any other way of signing in does need: its people sign in with
        # the gateway. The tenant of the bot's Microsoft application is given with its ID and secret, and is the bot's.
        application = {"revision": bot["revision"], "app_id": APP, "client_secret": "synthetic"}
        unnamed = await alice.put(f"/api/bots/{bot['id']}/teams", json=application)
        assert (unnamed.status_code, unnamed.json()["detail"]) == (422, "Give the directory (tenant) ID of the bot's Microsoft application.")
        assert (await alice.put(f"/api/bots/{bot['id']}/teams", json=application | {"tenant_id": "contoso"})).status_code == 422
        for name, value in (("moyai_gateway_login", False), ("cloudflare_access_login", True)):
            with monkeypatch.context() as another_sign_in:
                another_sign_in.setattr(settings, name, value)
                assert teams.public_url() is None
        connected = await alice.put(f"/api/bots/{bot['id']}/teams", json=application | {"tenant_id": TENANT})
        assert connected.status_code == 200, connected.text
        assert (connected.json()["tenant_id"], connected.json()["app_tenant_id"]) == (None, TENANT)
        assert (await alice.get(f"/api/bots/{bot['id']}/teams/package")).status_code == 200
        async with database.sessions() as db:
            assert type(teams).adapter(teams, await db.get(BotTeamsApp, bot["id"]))._tenant_id == TENANT

        # Someone who has not signed in from Teams is not answered yet, the bot's creator included. In a personal chat
        # the bot says where to sign in; where others would read its reply, it asks for a personal chat. Their
        # messages wait for the sign-in.
        reply = await teams_message(alices, "personal", name="Alice\n" + "a" * 90)
        link = link_in(reply)
        assert link.startswith(MOYAI + "/auth/litellm/chat?link=") and await turns() == []
        for shared in ("groupChat", "channel"):
            public = await teams_message(alices, shared)
            assert "personal chat" in public and "auth/litellm" not in public
        assert "can't tell which Microsoft account" in await teams_message(None, "personal")  # No directory ID: nobody to sign in as.
        assert f"make the {shown} you in Moyai" in (await alice.get(link)).text
        landed = await sign_in_from(alice, gateway, link, "alice")
        assert f"{shown} is now you in Moyai" in landed and "is answering the message you sent" in landed

        # The messages that waited are answered without being sent again. From then on a message from that Teams
        # account is a message from that gateway account, in any chat and however its directory ID is capitalized.
        assert await teams_message() == ""
        assert [(turn.actor_id, turn.billing_payer_id) for turn in await turns()] == [(ACCOUNT, None)] * 3
        assert await teams_message(alices.lower(), "groupChat") == "" and len(await turns()) == 4
        store, linked = runtime.product.store_proxy, "SELECT kind,name,linked_user_id FROM users WHERE id=?"
        assert await asyncio.to_thread(store.rows, linked, (f"teams:{TENANT}:{alices}".lower(),)) == [
            {"kind": "teams", "name": shown, "linked_user_id": ACCOUNT},
        ]

        # A used link does not work again. Someone else signs in from their own link and is then themselves to the
        # bot, which is not shared with them yet and says so.
        assert "already used" in await sign_in_from(bob, gateway, link, "bob")
        assert "is now you in Moyai" in await sign_in_from(bob, gateway, link_in(await teams_message(bobs, "personal")), "bob")
        assert "don't have access to this bot" in await teams_message()
        bob.headers["X-CSRF-Token"] = (await bob.get("/api/me")).json()["csrf"]
        assert (await bob.put(f"/api/bots/{bot['id']}/access-request", json={"revision": 0, "action": "request"})).status_code == 200
        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        (request,) = (await alice.get(f"/api/bots/{bot['id']}/access-requests")).json()["items"]
        approved = await alice.put(f"/api/bots/{bot['id']}/access-requests/{request['id']}", json={
            "revision": request["revision"], "bot_revision": request["bot_revision"], "action": "approve", "acknowledge_history": True,
        })
        assert approved.status_code == 200, approved.text

        async def payer_of_bobs_next_message() -> str | None:
            assert await teams_message(bobs, "personal") == ""
            turn = (await turns())[-1]
            assert turn.actor_id == BOBS_ACCOUNT
            return turn.billing_payer_id

        async def the_gateway_refuses_the_creators_sign_in() -> None:
            await credential_runs_out(runtime, ACCOUNT)
            gateway.refuse_token = True
            with pytest.raises(PermissionError):
                await gateway_login.authorize_request(httpx.Request("POST", GATEWAY + "/v1/responses"), database, ACCOUNT)
            gateway.refuse_token = False

        async def payer_once_the_gateway_refused_the_creators_sign_in() -> str | None:
            """Who pays for Bob's next message after the gateway refused to renew Alice's sign-in. She then signs in again."""
            await the_gateway_refuses_the_creators_sign_in()
            payer = await payer_of_bobs_next_message()
            assert (await sign_in(alice, gateway)).status_code == 303
            return payer

        # Who pays for their messages is the administrator's setting, as for a message to the bot on the web: the
        # sender until it is set, then the sender or the creator. The creator pays only while the gateway still
        # takes their own sign-in: once it has refused to renew it, the sender pays.
        assert await payer_of_bobs_next_message() == BOBS_ACCOUNT
        await gateway_administrator(admin, gateway)
        for revision, (mode, payer) in enumerate((("message_sender", BOBS_ACCOUNT), ("session_creator", ACCOUNT))):
            chosen = await admin.put("/api/settings/admin/billing", json={"mode": mode, "revision": revision})
            assert chosen.status_code == 200, chosen.text
            assert await payer_of_bobs_next_message() == payer
        assert await payer_once_the_gateway_refused_the_creators_sign_in() == BOBS_ACCOUNT
        assert await payer_of_bobs_next_message() == ACCOUNT  # She has signed in again, so the setting stands again.

        # A bot works under the sign-in its creator set it up in. When she signs out it is stopped for everyone, and
        # once she has signed in again it goes on by itself, for them and for her.
        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        assert (await alice.post("/api/logout")).status_code == 200
        assert "can't start this for you right now" in await teams_message(bobs, "personal")
        stopped = await bob.post(f"/api/bots/{bot['id']}/messages", json={"prompt": "Hello", "request_key": "stopped"})
        assert (stopped.status_code, stopped.json()["detail"]) == (409, "The bot payer's access changed.")
        assert (await sign_in(alice, gateway)).status_code == 303
        assert await payer_of_bobs_next_message() == ACCOUNT
        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        assert (await alice.post(f"/api/bots/{bot['id']}/messages", json={"prompt": "Hello", "request_key": "again"})).status_code == 202
        # While her sign-in stands the bot follows it: an administrator changing her role does not stop the bot. Once
        # the gateway has refused it, a change to her access stops the bot until the gateway takes her sign-in again.
        roles = "/api/settings/users/role"
        assert (await admin.put(roles, json={"user_id": ACCOUNT, "role": "admin", "revision": 0})).status_code == 200
        assert await payer_of_bobs_next_message() == ACCOUNT
        await the_gateway_refuses_the_creators_sign_in()
        assert await payer_of_bobs_next_message() == BOBS_ACCOUNT
        assert (await admin.put(roles, json={"user_id": ACCOUNT, "role": "member", "revision": 1})).status_code == 200
        assert "can't start this for you right now" in await teams_message(bobs, "personal")
        assert await gateway_login.authorize_request(httpx.Request("POST", GATEWAY + "/v1/responses"), database, ACCOUNT)
        assert await payer_of_bobs_next_message() == ACCOUNT

        # A sign-in that lands while a message is being read, here just after its sender was found not signed in,
        # finds nothing of it held, and the link then shown for it no longer works. The message is brought back all
        # the same and answered. When bringing it back fails, it is read again.
        async def lands(db, sender_id, found=database.product_identity.gateway_account) -> str | None:
            account = await found(db, sender_id)
            await asyncio.to_thread(store.link_sender_to_gateway, sender_id, 0, ACCOUNT, "")
            return account

        async def fails(sender_id) -> int:
            raise OSError("The database did not answer.")

        admitted = len(await turns())
        for racer, brought_back in (("66666666-6666-6666-6666-666666666666", teams.release), ("77777777-7777-7777-7777-777777777777", fails)):
            with monkeypatch.context() as reading:
                reading.setattr(database.product_identity, "gateway_account", lands)
                reading.setattr(teams, "release", brought_back)
                assert "auth/litellm" in await teams_message(racer, "personal")
            async with database.sessions.begin() as db:  # A read that failed is due again.
                await db.execute(update(BotTeamsMessage).where(BotTeamsMessage.status == "received").values(next_attempt=""))
            assert await teams_message() == ""
        assert len(await turns()) == admitted + 2

        # When the gateway ends someone's sign-in they are shown a new link, as they are after signing out.
        await credential_runs_out(runtime, BOBS_ACCOUNT)
        gateway.refuse_token = True
        again = link_in(await teams_message(bobs, "personal", name="\u202e \u200b"))
        gateway.refuse_token = False
        # A held message whose ten minutes are over is not answered, even though the gateway takes its sender's
        # sign-in again by then and whether or not the bot has looked at its messages since. The link still works,
        # and its page promises no answer.
        admitted = len(await turns())
        await links_run_out()
        landed = await sign_in_from(bob, gateway, again, "bob")
        assert f"<p>The Teams account {bobs} is now you" in landed and "Send Moyai your message again" in landed  # Whatever their name is.
        assert await teams_message() == "" and len(await turns()) == admitted
        assert await teams_message(bobs, "personal") == "" and len(await turns()) == admitted + 1
        bob.headers["X-CSRF-Token"] = (await bob.get("/api/me")).json()["csrf"]

        # Signing out ends it too. When that lands while their message is being read, the link first told for it has
        # ended with the sign-out: the message is read again and they are told one that works.
        async def signs_out(db, sender_id, found=database.product_identity.gateway_account) -> str | None:
            account = await found(db, sender_id)
            assert not account or (await bob.post("/api/logout")).status_code == 200
            return account

        with monkeypatch.context() as reading:
            reading.setattr(database.product_identity, "gateway_account", signs_out)
            assert "auth/litellm" in await teams_message(bobs, "personal")
        again_after_sign_out = link_in(await teams_message())
        assert again_after_sign_out.startswith(MOYAI + "/auth/litellm/chat?link=")
        # A message whose sender has not signed in by the time the link runs out is dropped, with nothing more said.
        # So is one first read too late for a link.
        assert (await teams.receive(bot["id"], "Bearer token", activity(identity="late", sender=bobs))).accepted
        await links_run_out()
        assert await teams_message() == ""
        async with database.sessions() as db:
            assert set(await db.scalars(select(BotTeamsMessage.status))) == {"admitted", "sent", "failed"}
        # Signing in after that, while only someone else's message waits, answers nothing: the page says to send it again.
        other = "55555555-5555-5555-5555-555555555555"
        assert "auth/litellm" in await teams_message(other, "personal")
        # Brought back while its sender has still not signed in, a message waits on and they are told nothing more.
        assert await teams.release(f"teams:{TENANT}:{other}") == 1 and await teams_message() == ""
        async with database.sessions() as db:
            waits = BotTeamsMessage.next_attempt > (datetime.now(UTC) + timedelta(minutes=5)).isoformat()
            assert len(list(await db.scalars(select(BotTeamsMessage.id).where(waits)))) == 1
        assert "Send Moyai your message again" in await sign_in_from(bob, gateway, again_after_sign_out, "bob")
        assert await teams_message() == ""
        audit = "SELECT reason FROM identity_audit WHERE source_id=? ORDER BY id"
        assert [row["reason"] for row in await asyncio.to_thread(store.rows, audit, (f"teams:{TENANT}:{bobs}",))] == [
            "gateway_sign_in", "gateway_sign_in", "gateway_sign_out", "gateway_sign_in",
        ]

        # With gateway sign-in off, a Teams sender is whoever signs in to Moyai with that Microsoft account, as before.
        settings.moyai_gateway_login = False
        assert "couldn't match your Microsoft account" in await teams_message(alices, "personal")
        settings.moyai_gateway_login = True

        # Disconnecting the bot's Teams application ends what came in through it, a held message included.
        async def statuses() -> set[str]:
            async with database.sessions() as db:
                return set(await db.scalars(select(BotTeamsMessage.status)))

        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        revision = (await alice.get(f"/api/bots/{bot['id']}")).json()["revision"]
        assert "held" in await statuses()
        assert (await alice.post(f"/api/bots/{bot['id']}/teams/disconnect", json={"revision": revision})).status_code == 200
        assert "held" not in await statuses()


async def test_a_bots_own_slack_app_sends_the_sign_in_link_and_then_answers_that_account(product, slack_sdk):
    runtime, gateway, browser = product
    runtime.settings.public_url, database, slack = MOYAI, runtime.database, runtime.bot_slack

    async def slack_message(user: str = "UALICE01", kind: str = "message", channel: str = "DIRECT01", age: float = 0, **more) -> list[str]:
        """One Slack event through the bot's own app, or with no user only what waits. The answer is every sign-in link sent."""
        before = len(slack_sdk.calls)
        if user:
            stamp = f"{time.time() - age:.6f}"
            raw, headers = signed(event(event_id="Ev" + stamp, event={
                "type": kind, "user": user, "channel": channel, "channel_type": "im" if channel.startswith("D") else "channel",
                "ts": stamp, "text": "<@UBOT001> hello", **more,
            }))
            assert (await alice.post(f"/hooks/bots/{bot['id']}/slack", content=raw, headers=headers)).status_code == 200
        await slack.inputs()
        private = [body for method, body in slack_sdk.calls[before:] if method == "chat.postEphemeral"]
        assert all((body["channel"], body["user"], body.get("thread_ts")) == (channel, user, more.get("thread_ts")) for body in private)
        return [body["text"].partition("|")[0].removeprefix("<") for body in private]

    async def turns() -> list[str]:
        async with database.sessions() as db:
            return list(await db.scalars(select(Turn.actor_id).order_by(Turn.created_at)))

    async with browser() as alice, browser() as bob:
        assert (await sign_in(alice, gateway)).status_code == 303
        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        bot = (await alice.post("/api/bots", json={"request_key": "slack", "name": "Release helper"})).json()["bot"]
        app = (await alice.put(f"/api/bots/{bot['id']}/slack/app", json={
            "revision": bot["revision"], "app_id": "ATEST001", "client_id": "123.456", "client_secret": "synthetic", "signing_secret": "synthetic-signing-secret",
        })).json()
        start = (await alice.post(f"/api/bots/{bot['id']}/slack/oauth", json={"revision": app["revision"]})).json()["url"]
        done = {"state": parse_qs(urlsplit(start).query)["state"][0], "code": "synthetic-code"}
        assert "bot_slack=connected" in (await alice.get("/oauth/bots/slack/complete", params=done)).headers["location"]
        revision = (await alice.get(f"/api/bots/{bot['id']}")).json()["revision"]
        assert (await alice.put(f"/api/bots/{bot['id']}/slack/channels", json={"revision": revision, "channel_ids": ["CPUBLIC1"]})).status_code == 200
        (link,) = await slack_message()  # Not signed in from Slack yet, the bot's creator included: shown the link once, and the message waits.
        assert link.startswith(MOYAI + "/auth/litellm/chat?link=") and await slack_message("") == [] and await turns() == []
        async with database.sessions() as db:  # It waits for as long as the link can work, not until the next retry.
            assert await db.scalar(select(func.count()).where(BotSlackInboxSchedule.next_attempt > (datetime.now(UTC) + timedelta(minutes=5)).isoformat())) == 1
        assert await slack_message(channel="CPUBLIC1") == []  # Slack delivers a channel mention twice: one of the two gets the link, in its thread.
        assert len(await slack_message(kind="app_mention", channel="CPUBLIC1", thread_ts="1795900000.000001")) == 1
        assert await slack_message(age=601) == []  # Too old for a link to still work.
        (bobs,) = await slack_message("UBOB0001")
        assert "is answering the message you sent" in await sign_in_from(alice, gateway, link, "alice")
        assert await slack_message("") == [] and await turns() == [ACCOUNT] * 2  # What waited for that sender is answered, nobody else's.
        assert await slack_message() == [] and await turns() == [ACCOUNT] * 3
        assert "is now you in Moyai" in await sign_in_from(bob, gateway, bobs, "bob") and await slack_message("UBOB0001") == [] and await turns() == [ACCOUNT] * 3  # Signing in does not share a bot.
        alice.headers["X-CSRF-Token"] = (await alice.get("/api/me")).json()["csrf"]
        revision = (await alice.get(f"/api/bots/{bot['id']}/sharing")).json()["revision"]
        assert (await alice.put(f"/api/bots/{bot['id']}/members", json={"revision": revision, "username": "bob", "acknowledge_history": True, "permissions": {"can_use": True}})).status_code == 200
        await credential_runs_out(runtime, BOBS_ACCOUNT)  # A sign-in the gateway has since refused does not count, though the bot is now shared.
        gateway.refuse_token = True
        (again,) = await slack_message("UBOB0001")
        gateway.refuse_token = False
        async with database.sessions.begin() as db:  # A message still waiting ten minutes after it was sent is never answered, however its sender signs in.
            await db.execute(update(BotSlackInboxSchedule).values(next_attempt="2000"))
        assert "Send Moyai your message again" in await sign_in_from(bob, gateway, again, "bob") and await slack_message("") == [] and await turns() == [ACCOUNT] * 3
        assert await slack_message("UBOB0001") == [] and await turns() == [ACCOUNT] * 3 + [BOBS_ACCOUNT]  # Their next one is.
        async with database.sessions() as db:  # Until an administrator chooses who pays, it is theirs to pay for as well.
            assert await db.scalar(select(Turn.billing_payer_id).where(Turn.actor_id == BOBS_ACCOUNT)) == BOBS_ACCOUNT
        assert (await alice.post("/api/logout")).status_code == 200  # Signing out of Moyai ends it.
        async with database.sessions() as db:
            taken, sent = await db.scalar(select(SlackInbox.id).where(SlackInbox.status == "bot_admitted").order_by(SlackInbox.created_at)), len(slack_sdk.calls)
        await slack.profiles.refresh(taken)  # A message that was already taken up is shown no link.
        assert len(await slack_message()) == 1 and len(slack_sdk.calls) == sent + 1


async def test_chat_signin_page_renders_branded_html_and_retryable_error_on_gateway_503(product):
    from moyai import gateway_login

    runtime, gateway, browser = product
    link = gateway_login.chat_link(runtime, "slack:TTEST0001:UALICE001", "Slack account UALICE001")
    fail_once = True

    def upstream(request):
        nonlocal fail_once
        if fail_once:
            fail_once = False
            return httpx.Response(503)
        return gateway(request)

    runtime.database.gateway_login_transport = httpx.MockTransport(upstream)
    async with browser() as client:
        page = await client.get(link)
        assert page.status_code == 200
        assert "text/html" in page.headers["content-type"]
        assert "Moyai <small>by LiteLLM</small>" in page.text
        assert "data:image/svg+xml;base64," in page.text
        assert "/assets/appearance.js" in page.text
        assert "Slack account UALICE001" in page.text
        assert "moyai.example" in page.text
        assert "Continue with LiteLLM Gateway" in page.text

        failed = await client.post(link)
        assert failed.status_code == 503
        assert "text/html" in failed.headers["content-type"]
        assert "Sign-in temporarily unavailable" in failed.text
        assert "LiteLLM Gateway sign-in is temporarily unavailable." in failed.text
        assert "Try again" in failed.text

        retried = await client.post(link)
        assert retried.status_code == 303
        assert retried.headers["location"].startswith(GATEWAY + "/authorize?")

