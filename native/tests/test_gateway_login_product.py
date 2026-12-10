"""Login via LiteLLM Gateway and username accounts on the product app, with its accounts in real PostgreSQL."""

from __future__ import annotations

import asyncio
import hashlib
import json
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import httpx
import psycopg
import pytest
import pytest_asyncio
from app.schema_migrations import migrate
from fastapi import HTTPException
from pydantic_ai.models.test import TestModel as LocalTestModel
from test_gateway_login import CALLBACK, GATEWAY, MOYAI, Gateway, saved_credential, sign_in
from test_product_deployment import configured
from test_product_deployment import environment as deployment_environment
from test_product_deployment import isolated_postgres as postgres_fixture

from moyai.api import create_app
from moyai.product_resources import ProductResources
from moyai.product_start import prepare_native_schema
from moyai.runtime import Runtime
from moyai.settings import Settings

environment = deployment_environment
isolated_postgres = postgres_fixture
ACCOUNT = "litellm:" + hashlib.sha256(GATEWAY.encode()).hexdigest() + ":alice"
PASSWORD = "synthetic-bootstrap-password"


@pytest_asyncio.fixture
async def product(isolated_postgres):
    config = configured({
        **isolated_postgres, "MOYAI_PUBLIC_URL": MOYAI, "LITELLM_API_BASE": GATEWAY + "/v1",
        "MOYAI_GATEWAY_LOGIN": "true", "WORKSPACE_PASSWORD": PASSWORD,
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
