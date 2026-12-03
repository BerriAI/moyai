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
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ModelResponse, ToolCallPart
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


async def login(state, browser, prefix, name, email=None, *, oid=None):
    start = await browser.post(prefix + "/api/auth/entra/start", json={})
    assert start.status_code == 200, start.text
    challenge = parse_qs(urlsplit(start.json()["url"]).query)
    assert challenge["redirect_uri"] == [str(browser.base_url).rstrip("/") + prefix + "/auth/entra/callback"]
    assert challenge["code_challenge_method"] == ["S256"]
    state.claims.update(oid=oid or str(uuid4()), sub=str(uuid4()), name=name, nonce=challenge["nonce"][0])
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


@pytest.mark.parametrize("product_app", [{
    "GOOGLE_CLIENT_ID": "fixture-client", "GOOGLE_CLIENT_SECRET": "fixture-secret",
    "GOOGLE_ALLOWED_DOMAINS": "example.test", "GOOGLE_ADMIN_EMAILS": "admin@example.test",
}], indirect=True)
@pytest.mark.parametrize("prefix", ["/team"])
async def test_chat_picker_searches_verified_email_and_disambiguates_display_names(product_app, entra_provider, prefix):
    _, browser, env = product_app
    email = "alex@example.test"
    async with browser() as owner, browser() as microsoft, browser() as google:
        await login(entra_provider, owner, prefix, "Owner")
        person = await login(entra_provider, microsoft, prefix, email, email)
        start = await google.post(prefix + "/api/auth/google/start", json={})
        assert start.status_code == 200
        challenge = parse_qs(urlsplit(start.json()["url"]).query)
        entra_provider.claims.update(iss="https://accounts.google.com", aud=env["GOOGLE_CLIENT_ID"], sub="fixture-alex",
                                     email=email, email_verified=True, hd="example.test", name="Alex", nonce=challenge["nonce"][0])
        callback = await google.get(prefix + "/auth/google/callback", params={"state": challenge["state"][0], "code": "fixture-code"})
        assert callback.status_code == 303 and "signin=" not in callback.headers["location"]
        account = (await google.get(prefix + "/api/me")).json()["user"]["id"]
        assert account == "google:fixture-alex"
        chat = await owner.post(prefix + "/api/sessions", json={"visibility": "restricted"})
        people = prefix + "/api/sessions/" + chat.json()["id"] + "/sharing/people"
        matches = (await owner.get(people, params={"q": "alex"})).json()
        assert {m["id"] for m in matches} == {person["id"], account}
        exact, = (await owner.get(people, params={"q": email})).json()
        assert (exact["id"], exact["username"]) == (account, email)
        stable, = (await owner.get(people, params={"q": person["id"]})).json()
        assert (stable["id"], stable["username"]) == (person["id"], person["id"])


@pytest.mark.parametrize("prefix", ["", "/team"])
async def test_bot_sharing_uses_entra_account_id_without_trusting_email(product_app, entra_provider, prefix):
    _, browser, _ = product_app
    async with browser() as owner, browser() as recipient, browser() as replacement:
        await login(entra_provider, owner, prefix, "Bot owner")
        person = await login(entra_provider, recipient, prefix, "Bot reader", "reader@example.test")
        other = await login(entra_provider, replacement, prefix, "Different reader", "reader@example.test")
        created = await owner.post(prefix + "/api/bots", json={
            "name": "Shared review bot", "request_key": "entra-bot-sharing",
        })
        assert created.status_code < 300, created.text
        path = prefix + "/api/bots/" + created.json()["bot"]["id"]
        member = {
            "revision": 1, "username": "reader@example.test",
            "permissions": {"can_use": True}, "acknowledge_history": True,
        }
        assert (await owner.put(path + "/members", json=member)).status_code == 422
        granted = await owner.put(path + "/members", json={**member, "username": person["id"]})
        assert granted.status_code == 200, granted.text
        assert [(m["user_id"], m["username"]) for m in granted.json()["members"]][1:] == [
            (person["id"], person["id"]),
        ]
        assert (await recipient.get(path)).status_code == 200
        assert other["id"] != person["id"]
        assert (await replacement.get(path)).status_code == 404


@pytest.mark.parametrize("prefix", ["", "/team"])
async def test_product_entra_registration_roles_private_chats_and_logout(product_app, entra_provider, prefix):
    runtime, browser, env = product_app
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
        restricted = await alice.post(prefix + "/api/sessions", json={"visibility": "restricted", "title": "Release review"})
        assert restricted.status_code < 300, restricted.text
        shared = prefix + "/api/sessions/" + restricted.json()["id"]
        assert (await bob.get(shared)).status_code == 404
        people = shared + "/sharing/people"
        assert (await alice.get(people, params={"q": "bob@example.test"})).json() == []
        found = await alice.get(people, params={"q": "Bob"})
        assert found.status_code == 200, found.text
        candidate, = found.json()
        assert (candidate["id"], candidate["username"]) == (second["id"], second["id"])
        assert (await alice.get(people, params={"q": second["id"]})).json() == [candidate]
        invited = await alice.put(shared + "/sharing", json={
            "user_id": candidate["id"], "revision": candidate["revision"], "role": "contributor",
        })
        assert invited.status_code == 200, invited.text
        payloads = [{"prompt": "Prepare a sketch", "request_key": "same-request"},
                    {"prompt": "Review the sketch", "request_key": "same-request"}]
        responses = await asyncio.gather(alice.post(shared + "/messages", json=payloads[0]),
                                         bob.post(shared + "/messages", json=payloads[1]))
        assert all(r.status_code == 202 for r in responses), [r.text for r in responses]
        who = {r.json()["actor_id"]: r.json()["id"] for r in responses}
        assert set(who) == {first["id"], second["id"]}
        assert (await bob.post(shared + "/messages", json=payloads[1])).json()["id"] == who[second["id"]]
        await runtime.database.engine.dispose()
        detail = await bob.get(shared, params={"resolve": "true", "include_messages": "true"})
        assert detail.status_code == 200, detail.text
        result = detail.json()
        assert result["session"]["chat_role"] == "contributor"
        assert result["reference"]["visibility"] == "restricted"
        assert {(m["author_name"], m["author_id"]) for m in result["messages"]} == {
            ("Alice", first["id"]), ("Bob", second["id"]),
        }
        renamed = await login(st, bob, prefix, "Robert", oid=st.claims["oid"])
        assert renamed["id"] == second["id"]
        current, = (await alice.get(people, params={"q": "Robert"})).json()
        assert (current["name"], current["id"]) == ("Robert", second["id"])
        assert (await alice.get(people, params={"q": "Bob"})).json() == []
        search = prefix + "/api/history/search"
        history = await bob.get(search, params={"q": "Release review"})
        match, = history.json()["sessions"]
        assert (match["id"], match["visibility"], match["capabilities"]["continue"]) == (
            restricted.json()["id"], "restricted", True,
        )
        async with browser() as replacement:
            reassigned = await login(st, replacement, prefix, "New employee", "bob@example.test")
            assert reassigned["id"] != second["id"]
            assert (await replacement.get(shared)).status_code == 404
            assert (await replacement.get(search, params={"q": "Release review"})).json()["sessions"] == []
        assert (await alice.put(shared + "/sharing", json={
            "user_id": second["id"], "revision": 1, "role": "viewer",
        })).status_code == 200
        assert (await bob.post(shared + "/messages", json=payloads[1])).status_code == 403
        assert (await bob.get(shared)).json()["session"]["chat_role"] == "viewer"
        assert (await alice.put(shared + "/sharing", json={
            "user_id": second["id"], "revision": 2, "role": None,
        })).status_code == 200
        assert (await bob.get(shared)).status_code == 404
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
        assert (directory["activity"][0]["actor"], directory["activity"][0]["email"]) == ("Alice", "Robert")
        assert (await alice.post(prefix + "/api/logout")).status_code == 200
        assert (await alice.get(path)).status_code == 401


@pytest_asyncio.fixture
async def running_worker(product_app):
    _, _, env = product_app
    worker_config = configured({**env, "MOYAI_RUNTIME_ROLE": "worker"})
    worker = Runtime(Settings(_env_file=None), product_config=worker_config)
    try:
        await worker.start(models={worker.settings.default_model: LocalTestModel()})
        await worker.product_drain.register_worker()
        await worker.product_drain.request(paused=False, expected_generation=0, request_key="start-worker")
        yield worker
    finally:
        await worker.close()


@pytest.mark.parametrize("prefix", ["/team"])
async def test_only_the_requesting_contributor_can_answer_a_shared_approval(product_app, running_worker, entra_provider, prefix):
    _, browser, env = product_app
    worker = running_worker
    async with browser() as owner, browser() as writer, browser() as peer, browser() as viewer:
        await login(entra_provider, owner, prefix, "Owner")
        chat = await owner.post(prefix + "/api/sessions", json={"visibility": "restricted"})
        assert chat.status_code < 300
        path = prefix + "/api/sessions/" + chat.json()["id"]
        for client, name, role in ((writer, "Writer", "contributor"), (peer, "Peer", "contributor"),
                                   (viewer, "Viewer", "viewer")):
            person = await login(entra_provider, client, prefix, name)
            grant = await owner.put(path + "/sharing", json={"user_id": person["id"], "revision": 0, "role": role})
            assert grant.status_code == 200
        # A workspace administrator who is a viewer here still gets the read-only chat.
        async with browser() as admin:
            bootstrap = await admin.post(prefix + "/api/login", json={"password": env["WORKSPACE_PASSWORD"]})
            admin.headers["X-CSRF-Token"] = bootstrap.json()["csrf"]
            viewer_id = (await viewer.get(prefix + "/api/me")).json()["user"]["id"]
            promoted = await admin.put(prefix + "/api/settings/users/role", json={
                "user_id": viewer_id, "role": "admin", "revision": 0,
            })
            assert promoted.status_code == 200
        assert (await viewer.get(prefix + "/api/me")).json()["user"]["role"] == "admin"
        submitted = await writer.post(path + "/messages", json={"prompt": "Review a change", "request_key": "review"})
        assert submitted.status_code == 202
        turn = await worker.database.claim_next()
        assert turn and turn.id == submitted.json()["id"]
        run = await worker.admission.prepare(turn.id)
        call = ToolCallPart("write_file", {"path": "review.txt", "content": "Reviewed"}, tool_call_id="write")
        pending = Conversation(conversation_id=run.scope.conversation_id, messages=[ModelResponse(parts=[call])],
                               deferred_tool_requests=DeferredToolRequests(approvals=[call]))
        assert await worker.database.save_result(run.scope, conversation=ConversationTypeAdapter.dump_json(pending).decode(),
                                                  output="", workspace=None, usage={}, deferred=True)
        body = {"turn_id": turn.id, "request_key": "approval", "approvals": {"write": True}}
        for other in (owner, peer, viewer):
            detail = await other.get(path)
            assert detail.status_code == 200 and detail.json()["can_answer"] is False
            assert (await other.post(path + "/answers", json=body)).status_code == 403
        view = (await writer.get(path)).json()
        assert view["can_answer"] and view["pending"]["approvals"][0]["tool_call_id"] == "write"
        answered = await writer.post(path + "/answers", json=body)
        assert answered.status_code == 202, answered.text
        retry = await writer.post(path + "/answers", json=body)
        assert retry.status_code == 202 and retry.json()["id"] == answered.json()["id"]
        changed = await writer.post(path + "/answers", json={**body, "approvals": {"write": False}})
        assert changed.status_code == 409
        resumed = await worker.database.claim_next()
        assert resumed and resumed.id == answered.json()["id"]
        assert (await worker.admission.prepare(resumed.id)).deferred_results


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
