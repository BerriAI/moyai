"""Protocol unit tests and real-PostgreSQL session races.

Synthetic HTTP responses here test client invariants only. They are not provider
or actual-application E2E evidence.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs
from uuid import uuid4

import httpx2 as httpx
import jwt
import pytest
import pytest_asyncio
from fastapi import HTTPException
from pydantic import SecretStr, ValidationError
from sqlalchemy import MetaData, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from moyai.connected_apps.contracts import (
    RESOURCE_ROUTES,
    SCOPES,
    Binding,
    Capability,
    GatewayIdentity,
    Pairing,
    ResourceRoute,
)
from moyai.connected_apps.keys import InstallationKeys, digest, thumbprint
from moyai.connected_apps.models import GatewayCredential, GatewayPairing
from moyai.connected_apps.protocol import GatewayUnavailable, ProtocolClient
from moyai.connected_apps.repository import GrantRepository, GrantRevoked
from moyai.connected_apps.sessions import BrowserTransaction, SessionAuthority
from moyai.deployment_config import InstallationError
from moyai.security import Security

BASE = "https://gateway.example.test/prefix"
CLIENT = "llmca_client_" + "c" * 43
ACCESS = "llmca_at_" + "a" * 43
REFRESH = "llmca_rt_" + "r" * 43


@pytest.fixture
def keys(tmp_path):
    return InstallationKeys.create(tmp_path.resolve() / "private" / "keys.json", uuid4())


def capability():
    return Capability(
        protocol_version=1, issuer=BASE, resource=BASE, gateway_instance_id=uuid4(),
        authorization_endpoint=BASE + "/authorize", token_endpoint=BASE + "/token",
        revocation_endpoint=BASE + "/revoke", pairing_verification_endpoint=BASE + "/connected_apps/pairing/verify",
        identity_endpoint=BASE + "/connected_apps/me", code_challenge_methods_supported=["S256"],
        token_endpoint_auth_methods_supported=["private_key_jwt"],
        token_endpoint_auth_signing_alg_values_supported=["ES256"], dpop_signing_alg_values_supported=["ES256"],
        scopes_supported=list(SCOPES), resource_routes=[
            ResourceRoute(method=method, path=path, scope=scope,
                          rpc_method="message/send" if scope == "agents:invoke" else None)
            for method, path, scope in RESOURCE_ROUTES
        ],
    )


def token_body(deadline):
    return {
        "token_type": "DPoP", "access_token": ACCESS, "refresh_token": REFRESH, "expires_in": 300,
        "scope": " ".join(SCOPES), "grant_expires_at": deadline.isoformat(),
    }


def identity_for(pairing):
    return GatewayIdentity(
        issuer=BASE, gateway_instance_id=pairing.connected_apps.gateway_instance_id,
        sub=uuid4(), grant_id=uuid4(), context_kind="team", team_id="engineering",
        team_incarnation_id=uuid4(), grant_expires_at=datetime.now(UTC) + timedelta(hours=1),
    )


def test_separate_keys_and_proof_target(keys, tmp_path):
    loaded = InstallationKeys.read(tmp_path.resolve() / "private" / "keys.json", keys.installation_id)
    assert thumbprint(loaded.client_auth) == thumbprint(keys.client_auth)
    assert thumbprint(keys.client_auth) != thumbprint(keys.dpop)
    proof = keys.proof("get", BASE + "/v1/models?ignored=value", access_token=ACCESS)
    decoded = jwt.decode(proof, keys.dpop.public_key(), algorithms=["ES256"])
    assert decoded["htu"] == BASE + "/v1/models"
    assert decoded["htm"] == "GET" and decoded["ath"] == digest(ACCESS.encode())
    assert jwt.get_unverified_header(proof)["typ"] == "dpop+jwt"
    assert "d" not in jwt.get_unverified_header(proof)["jwk"]
    assert ACCESS not in repr(keys)
    assertion = keys.client_assertion(CLIENT, BASE)
    decoded = jwt.decode(assertion, keys.client_auth.public_key(), algorithms=["ES256"], audience=BASE)
    assert decoded["sub"] == decoded["iss"] == CLIENT and decoded["exp"] - decoded["iat"] == 60
    assert decoded["aud"] == BASE
    assert jwt.get_unverified_header(assertion)["typ"] == "client-authentication+jwt"


def test_keystore_loss_corruption_and_links_do_not_regenerate(keys, tmp_path):
    path = tmp_path.resolve() / "private" / "keys.json"
    with pytest.raises(InstallationError):
        InstallationKeys.read(path, uuid4())
    path.chmod(0o644)
    with pytest.raises(InstallationError):
        InstallationKeys.create(path, keys.installation_id)
    path.chmod(0o600)
    linked = path.with_name("linked.json")
    linked.symlink_to(path)
    with pytest.raises(InstallationError):
        InstallationKeys.read(linked, keys.installation_id)
    path.write_text("{}")
    with pytest.raises(InstallationError):
        InstallationKeys.create(path, keys.installation_id)
    assert path.read_text() == "{}"


def test_contract_rejects_endpoint_scope_and_route_expansion():
    original = capability()
    for changes in (
        {"token_endpoint": "https://attacker.example/token"},
        {"scopes_supported": [*SCOPES, "admin"]},
        {"resource_routes": [*original.resource_routes, ResourceRoute(method="POST", path="/key/generate", scope="models:invoke")]},
        {"issuer": "http://gateway.example.test"},
    ):
        with pytest.raises(ValidationError):
            Capability.model_validate({**original.model_dump(), **changes})


def test_context_is_stable_across_login_but_changes_with_team_incarnation(keys):
    pairing = Pairing(client_id=CLIENT, installation_id=keys.installation_id, connected_apps=capability())
    identity = identity_for(pairing)
    assert identity.model_copy(update={"grant_id": uuid4()}).context_id == identity.context_id
    assert identity.model_copy(update={"team_incarnation_id": uuid4()}).context_id != identity.context_id
    assert identity.model_copy(update={"sub": uuid4()}).context_id != identity.context_id
    with pytest.raises(ValidationError):
        GatewayIdentity.model_validate({**identity.model_dump(), "context_kind": "personal"})


async def test_nonce_retry_regenerates_both_proofs_and_assertions(keys):
    observed = []
    deadline = datetime.now(UTC) + timedelta(hours=1)
    async def handler(request):
        form = parse_qs(request.content.decode())
        assertion = jwt.decode(form["client_assertion"][0], keys.client_auth.public_key(),
                               algorithms=["ES256"], audience=BASE)
        proof = jwt.decode(request.headers["DPoP"], keys.dpop.public_key(), algorithms=["ES256"])
        observed.append((assertion, proof))
        if len(observed) == 1:
            return httpx.Response(400, json={"error": "use_dpop_nonce"}, headers={"DPoP-Nonce": "nonce"})
        assert proof["nonce"] == "nonce"
        return httpx.Response(200, json=token_body(deadline))
    client = ProtocolClient(BASE, CLIENT, keys, transport=httpx.MockTransport(handler))
    try:
        pairing = Pairing(client_id=CLIENT, installation_id=keys.installation_id, connected_apps=capability())
        tokens = await client.refresh(pairing, SecretStr(REFRESH), deadline=deadline)
        assert tokens.access_token.get_secret_value() == ACCESS
        assert observed[0][0]["jti"] != observed[1][0]["jti"]
        assert observed[0][1]["jti"] != observed[1][1]["jti"]
    finally:
        await client.close()


async def test_refresh_cannot_extend_deadline_or_rotate_refresh(keys):
    deadline = datetime.now(UTC) + timedelta(hours=1)
    for changes in (
        {"grant_expires_at": (deadline + timedelta(seconds=1)).isoformat()},
        {"refresh_token": "llmca_rt_" + "z" * 43},
        {"token_type": "Bearer"},
    ):
        client = ProtocolClient(BASE, CLIENT, keys, transport=httpx.MockTransport(
            lambda request, changes=changes: httpx.Response(200, json={**token_body(deadline), **changes}),
        ))
        try:
            with pytest.raises(GatewayUnavailable):
                await client.refresh(
                    Pairing(client_id=CLIENT, installation_id=keys.installation_id, connected_apps=capability()),
                    SecretStr(REFRESH), deadline=deadline,
                )
        finally:
            await client.close()


@pytest_asyncio.fixture
async def persistence(keys):
    dsn = os.getenv("MOYAI_TEST_POSTGRES")
    if not dsn:
        pytest.skip("Set a disposable PostgreSQL URL for session race tests.")
    schema = "connected_test_" + uuid4().hex
    root = create_async_engine(dsn.replace("postgresql://", "postgresql+asyncpg://", 1))
    async with root.begin() as connection:
        await connection.execute(text(f'CREATE SCHEMA "{schema}"'))
    engine = create_async_engine(
        dsn.replace("postgresql://", "postgresql+asyncpg://", 1),
        connect_args={"server_settings": {"search_path": f'"{schema}",pg_catalog'}},
    )
    security = Security(b"p0RTz61WBk-vPpF8VskE7-4nmx64Z6t56uFpLalTN9E=")
    authority = SessionAuthority(schema, security)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    async with engine.begin() as connection:
        metadata = MetaData()
        for table in (GatewayPairing.__table__, GatewayCredential.__table__):
            table.to_metadata(metadata)
        await connection.run_sync(metadata.create_all)
        for ddl in (
            "CREATE TABLE users(id TEXT PRIMARY KEY,kind TEXT,email TEXT,name TEXT,created_at TEXT,updated_at TEXT)",
            "CREATE TABLE account_roles(user_id TEXT PRIMARY KEY,role TEXT,revision INTEGER,updated_by TEXT,updated_at TEXT)",
            ("CREATE TABLE gateway_identities(gateway_instance_id TEXT,subject TEXT,user_id TEXT UNIQUE,"
             "PRIMARY KEY(gateway_instance_id,subject))"),
            ("CREATE TABLE gateway_login_transactions(state_hash TEXT PRIMARY KEY,browser_hash TEXT,"
             "verifier_ciphertext TEXT,return_path TEXT,expires_at BIGINT,expected_user_id TEXT,previous_session_id TEXT)"),
            ("CREATE TABLE gateway_login_sessions(id TEXT PRIMARY KEY,user_id TEXT,gateway_instance_id TEXT,"
             "subject TEXT,grant_id TEXT,context_id TEXT,expires_at BIGINT,revision INTEGER,revoked_at BIGINT)"),
        ):
            await connection.execute(text(ddl))
    try:
        yield sessions, authority, security
    finally:
        await engine.dispose()
        async with root.begin() as connection:
            await connection.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
        await root.dispose()


async def seed_login(keys, persistence):
    sessions, authority, security = persistence
    pairing = Pairing(client_id=CLIENT, installation_id=keys.installation_id, connected_apps=capability())
    identity = identity_for(pairing)
    login_id = uuid4()
    async with sessions.begin() as db:
        db.add(GatewayPairing(
            installation_id=str(keys.installation_id), contract=pairing.model_dump_json(exclude_none=True),
            client_auth_jkt=thumbprint(keys.client_auth), dpop_jkt=thumbprint(keys.dpop), revision=1,
        ))
        await db.flush()
        db.add(GatewayCredential(
            id=str(login_id), installation_id=str(keys.installation_id), status="pending", revision=1,
            pending_until=int(time.time()) + 600, identity=identity.model_dump_json(), scopes=" ".join(SCOPES),
            access_ciphertext=security.seal(ACCESS), refresh_ciphertext=security.seal(REFRESH),
            access_expires_at=int(time.time()) - 1, grant_expires_at=int(identity.grant_expires_at.timestamp()),
            lease_owner="", lease_until=0, revoke_after=0, revoke_attempts=0,
        ))
    async with sessions.begin() as db:
        user, binding = await authority.activate(
            db, login_id, identity, BrowserTransaction(SecretStr("verifier"), "/", None, None), allow_personal=False,
        )
    return pairing, identity, user, binding


async def test_browser_transaction_is_bound_and_single_use(persistence):
    sessions, authority, _ = persistence
    async with sessions.begin() as db:
        state, browser, verifier = await authority.begin(db, return_path="/")
    with pytest.raises(HTTPException):
        async with sessions.begin() as db:
            await authority.consume(db, state, "different-browser")
    async with sessions.begin() as db:
        assert (await authority.consume(db, state, browser)).verifier.get_secret_value() == verifier
    with pytest.raises(HTTPException):
        async with sessions.begin() as db:
            await authority.consume(db, state, browser)


async def test_logout_wins_against_inflight_refresh(keys, persistence):
    sessions, authority, security = persistence
    _, identity, user, binding = await seed_login(keys, persistence)
    started, release = asyncio.Event(), asyncio.Event()
    async def handler(request):
        started.set()
        await release.wait()
        return httpx.Response(200, json=token_body(identity.grant_expires_at))
    protocol = ProtocolClient(BASE, CLIENT, keys, transport=httpx.MockTransport(handler))
    repository = GrantRepository(sessions, security, protocol, authority.check)
    refresh = asyncio.create_task(repository.access(binding))
    try:
        await asyncio.wait_for(started.wait(), 5)
        async with sessions.begin() as db:
            await authority.logout(db, binding.session_id, user_id=user)
        release.set()
        with pytest.raises(GrantRevoked):
            await asyncio.wait_for(refresh, 5)
        with pytest.raises(GrantRevoked):
            await repository.current(binding)
        async with sessions() as db:
            record = await db.get(GatewayCredential, str(binding.session_id))
            assert record.status == "revoking" and record.revision == 2
            assert record.access_expires_at < time.time()
            assert record.refresh_ciphertext != REFRESH
    finally:
        release.set()
        await asyncio.gather(refresh, return_exceptions=True)
        await protocol.close()


async def test_revocation_outbox_retains_failure_then_erases_credentials(keys, persistence):
    sessions, authority, security = persistence
    _, _, user, binding = await seed_login(keys, persistence)
    failed = True
    async def handler(request):
        return httpx.Response(503 if failed else 200)
    protocol = ProtocolClient(BASE, CLIENT, keys, transport=httpx.MockTransport(handler))
    repository = GrantRepository(sessions, security, protocol, authority.check)
    try:
        async with sessions.begin() as db:
            await authority.logout(db, binding.session_id, user_id=user)
        assert await repository.drain_revocations() == 0
        async with sessions.begin() as db:
            record = await db.get(GatewayCredential, str(binding.session_id))
            assert record.status == "revoking" and record.refresh_ciphertext
            record.revoke_after = 0
        failed = False
        assert await repository.drain_revocations() == 1
        async with sessions() as db:
            record = await db.get(GatewayCredential, str(binding.session_id))
            assert record.status == "revoked" and not record.refresh_ciphertext and not record.access_ciphertext
    finally:
        await protocol.close()


@pytest.mark.parametrize("outcome", ["revoked", "forbidden", "changed_context", "renamed", "outage"])
async def test_remote_validation_preserves_only_current_context(keys, persistence, outcome):
    sessions, authority, security = persistence
    _, identity, _, binding = await seed_login(keys, persistence)
    requests = []

    async def handler(request):
        requests.append(request.url.path)
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json=token_body(identity.grant_expires_at))
        assert request.url.path.endswith("/connected_apps/me")
        if outcome in {"revoked", "forbidden", "outage"}:
            return httpx.Response({"revoked": 401, "forbidden": 403, "outage": 503}[outcome])
        changed = identity.model_copy(update=(
            {"team_incarnation_id": uuid4()} if outcome == "changed_context" else {"display_name": "New name"}
        ))
        return httpx.Response(200, json=changed.model_dump(mode="json"))

    protocol = ProtocolClient(BASE, CLIENT, keys, transport=httpx.MockTransport(handler))
    repository = GrantRepository(sessions, security, protocol, authority.check, authority=authority)
    try:
        if outcome in {"revoked", "forbidden", "changed_context"}:
            with pytest.raises(GrantRevoked):
                await repository.validate(binding)
            with pytest.raises(GrantRevoked):
                await repository.current(binding)
            async with sessions() as db:
                record = await db.get(GatewayCredential, str(binding.session_id))
                assert record.status == "revoking" and record.revision == 2
        elif outcome == "outage":
            with pytest.raises(GatewayUnavailable):
                await repository.validate(binding)
            assert await repository.current(binding) == identity
        else:
            await repository.validate(binding)
            assert await repository.current(binding) == identity
        assert requests == ["/prefix/token", "/prefix/connected_apps/me"]
    finally:
        await protocol.close()


async def test_logout_during_remote_validation_cannot_authorize_local_data(keys, persistence):
    sessions, authority, security = persistence
    _, identity, user, binding = await seed_login(keys, persistence)
    entered, release = asyncio.Event(), asyncio.Event()

    async def handler(request):
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json=token_body(identity.grant_expires_at))
        entered.set()
        await release.wait()
        return httpx.Response(200, json=identity.model_dump(mode="json"))

    protocol = ProtocolClient(BASE, CLIENT, keys, transport=httpx.MockTransport(handler))
    repository = GrantRepository(sessions, security, protocol, authority.check, authority=authority)
    validation = asyncio.create_task(repository.validate(binding))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        async with sessions.begin() as db:
            await authority.logout(db, binding.session_id, user_id=user)
        release.set()
        with pytest.raises(GrantRevoked):
            await asyncio.wait_for(validation, 5)
    finally:
        release.set()
        await asyncio.gather(validation, return_exceptions=True)
        await protocol.close()


@pytest.mark.parametrize("headers,expected", [
    ({"DPoP-Nonce": "n", "WWW-Authenticate": 'DPoP error="use_dpop_nonce", algs="ES256"',
      "x-litellm-connected-app-admission": "denied"}, True),
    ({"DPoP-Nonce": "n", "WWW-Authenticate": 'DPoP error="use_dpop_nonce"'}, False),
    ({"DPoP-Nonce": "n", "WWW-Authenticate": 'Bearer error="use_dpop_nonce"',
      "x-litellm-connected-app-admission": "denied"}, False),
    ({"DPoP-Nonce": "n", "WWW-Authenticate": 'DPoP error="invalid_token"',
      "x-litellm-connected-app-admission": "denied"}, False),
])
async def test_resource_nonce_requires_all_gateway_admission_evidence(keys, headers, expected):
    client = ProtocolClient(BASE, CLIENT, keys, transport=httpx.MockTransport(lambda _: httpx.Response(200)))
    try:
        assert client.resource_challenge(httpx.Response(401, headers=headers)) is expected
        assert client.resource_challenge(httpx.Response(200, headers=headers)) is False
        assert client.resource_nonce == ("n" if expected else None)
    finally:
        await client.close()


@pytest.mark.parametrize("method,requests", [("GET", 2), ("POST", 1)])
async def test_nonce_retries_reads_but_never_paid_or_mutating_operations(keys, method, requests):
    observed = []
    async def handler(request):
        proof = jwt.decode(request.headers["DPoP"], keys.dpop.public_key(), algorithms=["ES256"])
        observed.append(proof)
        if len(observed) == 1:
            return httpx.Response(401, headers={
                "DPoP-Nonce": "challenge", "WWW-Authenticate": 'DPoP error="use_dpop_nonce", algs="ES256"',
                "x-litellm-connected-app-admission": "denied",
            })
        return httpx.Response(200, json={"ok": True})
    client = ProtocolClient(BASE, CLIENT, keys, transport=httpx.MockTransport(handler))
    try:
        if method == "GET":
            assert (await client.resource(method, "/v1/models", SecretStr(ACCESS))).json() == {"ok": True}
            assert observed[0]["jti"] != observed[1]["jti"]
            assert observed[1]["nonce"] == "challenge"
        else:
            with pytest.raises(GatewayUnavailable):
                await client.resource(method, "/v1/responses", SecretStr(ACCESS), body={"model": "one"})
        assert len(observed) == requests
    finally:
        await client.close()


async def test_resource_body_bound_and_redirect_are_fail_closed(keys):
    for response in (httpx.Response(200, content=b"x" * 65),
                     httpx.Response(302, headers={"Location": "https://elsewhere.example"})):
        requests = []
        async def handler(request, requests=requests, response=response):
            requests.append(request)
            return response
        client = ProtocolClient(BASE, CLIENT, keys, transport=httpx.MockTransport(handler))
        try:
            with pytest.raises(GatewayUnavailable):
                await client.resource("GET", "/v1/models", SecretStr(ACCESS), limit=64)
            assert len(requests) == 1
        finally:
            await client.close()


async def test_refresh_single_flight_across_brokers(keys, persistence):
    sessions, authority, security = persistence
    _, identity, _, binding = await seed_login(keys, persistence)
    calls = 0
    async def handler(request):
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.05)
        return httpx.Response(200, json=token_body(identity.grant_expires_at))
    client = ProtocolClient(BASE, CLIENT, keys, transport=httpx.MockTransport(handler))
    repositories = [GrantRepository(sessions, security, client, authority.check) for _ in range(3)]
    try:
        results = await asyncio.gather(*(repository.access(binding) for repository in repositories))
        assert calls == 1 and all(result.get_secret_value() == ACCESS for result in results)
    finally:
        await client.close()


async def test_dpop_rotation_revokes_existing_cookie_and_discards_credentials(keys, persistence):
    from dataclasses import replace
    from unittest.mock import AsyncMock

    from cryptography.hazmat.primitives.asymmetric import ec
    sessions, authority, security = persistence
    pairing, _, _, binding = await seed_login(keys, persistence)
    rotated = replace(keys, dpop=ec.generate_private_key(ec.SECP256R1()))
    client = ProtocolClient(BASE, CLIENT, rotated, transport=httpx.MockTransport(lambda _: httpx.Response(200)))
    client.pair = AsyncMock(return_value=pairing)
    repository = GrantRepository(sessions, security, client, authority.check, authority=authority)
    try:
        with pytest.raises(GatewayUnavailable):
            await repository.access(binding)
        await repository.pair()
        async with sessions() as db:
            with pytest.raises(GrantRevoked):
                await authority.check(db, binding)
            record = await db.get(GatewayCredential, str(binding.session_id))
            assert record.status == "revoked" and not record.refresh_ciphertext and not record.access_ciphertext
        with pytest.raises(GrantRevoked):
            await repository.access(binding)
    finally:
        await client.close()


async def test_auth_key_rotation_preserves_login_binding(keys, persistence):
    from dataclasses import replace
    from unittest.mock import AsyncMock

    from cryptography.hazmat.primitives.asymmetric import ec
    sessions, authority, security = persistence
    pairing, identity, _, binding = await seed_login(keys, persistence)
    rotated = replace(keys, client_auth=ec.generate_private_key(ec.SECP256R1()))
    client = ProtocolClient(BASE, CLIENT, rotated, transport=httpx.MockTransport(lambda _: httpx.Response(200)))
    client.pair = AsyncMock(return_value=pairing)
    repository = GrantRepository(sessions, security, client, authority.check, authority=authority)
    try:
        await repository.pair()
        assert await repository.current(binding) == identity
        async with sessions() as db:
            assert (await db.get(GatewayCredential, str(binding.session_id))).status == "active"
    finally:
        await client.close()


def test_broker_envelope_binds_operation_body_and_original_grant():
    from types import SimpleNamespace

    from moyai.connected_apps.contracts import Binding
    from moyai.connected_apps.service import ConnectedService
    from moyai.product_identity import ProductGrant
    security = Security(b"p0RTz61WBk-vPpF8VskE7-4nmx64Z6t56uFpLalTN9E=")
    service = ConnectedService(SimpleNamespace(
        product=SimpleNamespace(settings=SimpleNamespace(moyai_database_schema="product", session_secret="test" * 10)),
        product_identity=object(), security=security,
    ))
    binding = Binding(session_id=uuid4(), grant_id=uuid4(), context_id="a" * 64, revision=1)
    grant = ProductGrant("gateway:user", "b" * 64, binding)
    envelope = service.envelope("models", b"{}", grant)
    assert service.verify("models", b"{}", envelope) == grant
    for operation, body in (("execute", b"{}"), ("models", b'{"user_id":"other"}')):
        with pytest.raises(HTTPException):
            service.verify(operation, body, envelope)
    with pytest.raises(HTTPException):
        service.verify("models", b"{}", envelope + "tamper")
    wire = service.signer.loads(envelope)
    assert set(wire["grant"]["connected"]) == {"session_id", "grant_id", "context_id", "revision"}
    assert ACCESS not in str(wire) and REFRESH not in str(wire)


async def test_history_search_and_paging_cannot_cross_team_context(runtime, actor):
    from sqlalchemy import select

    from moyai.connected_apps.contracts import Binding
    from moyai.connected_apps.models import GatewayConversationContext
    from moyai.contracts import NewSession
    from moyai.models import Session
    from moyai.product_identity import ProductGrant
    from moyai.product_routes import ProductReadService, Reader
    first = await runtime.database.create_session(actor, NewSession(visibility="private"))
    second = await runtime.database.create_session(actor, NewSession(visibility="private"))
    shared = await runtime.database.create_session(actor, NewSession(visibility="shared"))
    async with runtime.database.sessions.begin() as db:
        db.add_all([
            GatewayConversationContext(session_id=first.id, context_id="a" * 64),
            GatewayConversationContext(session_id=second.id, context_id="b" * 64),
            GatewayConversationContext(session_id=shared.id, context_id="a" * 64),
        ])
    runtime.settings.gateway_connection_mode = "connected"
    binding = Binding(session_id=uuid4(), grant_id=uuid4(), context_id="a" * 64, revision=1)
    actor.product_grant = ProductGrant(actor.id, "f" * 64, binding)
    reader = Reader(actor)
    service = ProductReadService(runtime)
    async with runtime.database.sessions() as db:
        assert list(await db.scalars(select(Session.id).where(service.visible(reader)))) == [first.id]
    cursor = service.cursor_scope(reader, "all", "", False, False)
    actor.product_grant = ProductGrant(actor.id, "f" * 64, binding.model_copy(update={"context_id": "b" * 64}))
    async with runtime.database.sessions() as db:
        assert list(await db.scalars(select(Session.id).where(service.visible(reader)))) == [second.id]
    assert service.cursor_scope(reader, "all", "", False, False) != cursor
    assert service.history is service.files is service.continuations is None


async def test_connected_turn_preparation_allows_native_but_rejects_imported_history(runtime, actor):
    from moyai.continuations.product_continuation import prepare_product_turn
    from moyai.continuations.product_continuation_models import ProductContinuation
    from moyai.contracts import NewMessage, NewSession

    session = await runtime.database.create_session(actor, NewSession(visibility="private"))
    turn = await runtime.admission.submit(actor, session.id, NewMessage(prompt="Hello", request_key="prepare-connected"))
    await runtime.database.claim_next()
    prepared = await runtime.database.admission.prepare(turn.id)
    runtime.settings.gateway_connection_mode = "connected"
    assert await prepare_product_turn(runtime, prepared) is prepared
    async with runtime.database.sessions.begin() as db:
        db.add(ProductContinuation(
            source_schema="legacy", source_session_id="a" * 32, native_session_id=session.id,
            source_owner_id=actor.id, initiated_by=actor.id, source_fingerprint="a" * 64,
            history="", history_count=0, imported_count=0, workspace="",
            workspace_fingerprint="b" * 64, first_turn_id=turn.id,
        ))
    with pytest.raises(PermissionError, match="Legacy history"):
        await prepare_product_turn(runtime, prepared)


async def test_model_broker_envelope_roundtrips_original_connected_binding(runtime):
    from types import SimpleNamespace

    from moyai.contracts import RunScope
    from moyai.inference_usage import InferenceActivity, UsageCapture
    from moyai.product_grant import ProductGrant
    from moyai.product_inference_routes import _verify, broker_request

    binding = Binding(session_id=uuid4(), grant_id=uuid4(), context_id="a" * 64, revision=1)
    scope = RunScope(
        session_id="chat", turn_id="turn", actor_id="user", model="alias",
        product_grant=ProductGrant("user", "authority", binding),
    )
    service = SimpleNamespace(settings=SimpleNamespace(
        session_secret="synthetic-broker-secret", litellm_api_base=BASE + "/v1",
        broker_base_url="https://moyai.example.test/prefix", cloudflare_access_client_id="",
    ))
    activity = InferenceActivity(runtime.database, scope, "request/1", logical_identity="request", requests=1)
    original = httpx.Request("POST", BASE + "/v1/responses", json={"model": "alias", "input": "Hello"})
    signed = broker_request(service, original, UsageCapture(activity, "f" * 64, original))
    restored, identity, logical, ordinal, _ = _verify(
        service, signed.headers["authorization"], "responses", original.content,
    )
    assert restored.product_grant.connected == binding
    assert (identity, logical, ordinal) == ("request/1", "request", 1)
    assert signed.content == original.content


@pytest.mark.parametrize("connected", [False, True])
def test_model_settings_preserve_correlation_without_overriding_connected_identity(runtime, connected):
    from types import SimpleNamespace

    from moyai.agent import Authority
    from moyai.contracts import RunScope
    from moyai.product_grant import ProductGrant

    binding = Binding(session_id=uuid4(), grant_id=uuid4(), context_id="a" * 64, revision=1) if connected else None
    scope = RunScope(
        session_id="chat", turn_id="turn", actor_id="user", model="alias",
        product_grant=ProductGrant("user", "authority", binding),
    )
    settings = Authority(runtime.database).get_model_settings()(SimpleNamespace(deps=scope, run_id="run"))
    assert ("openai_user" in settings) is not connected
    if not connected:
        assert settings["openai_user"] == "user"
    assert settings["extra_body"] == {"metadata": {
        "moyai_session_id": "chat", "moyai_turn_id": "turn", "moyai_run_id": "run",
    }}


def test_rotation_candidate_preserves_installation_and_untouched_key(keys, tmp_path):
    from moyai.connected_apps.manage_keys import prepare_rotation
    source = tmp_path.resolve() / "private" / "keys.json"
    candidate = source.with_name("next.json")
    replacement = prepare_rotation(source, candidate, "client-auth")
    assert replacement.installation_id == keys.installation_id
    assert thumbprint(replacement.dpop) == thumbprint(keys.dpop)
    assert thumbprint(replacement.client_auth) != thumbprint(keys.client_auth)
    assert thumbprint(InstallationKeys.read(source, keys.installation_id).client_auth) == thumbprint(keys.client_auth)
    with pytest.raises(InstallationError):
        prepare_rotation(source, candidate, "dpop")


async def test_qualification_metadata_requires_explicit_loopback_opt_in(keys):
    local = "https://localhost:45443"
    metadata = json.loads(capability().model_dump_json().replace(BASE, local))
    metadata["qualification"] = True
    transport = httpx.MockTransport(lambda _: httpx.Response(200, json={"connected_apps": metadata}))
    client = ProtocolClient(local, CLIENT, keys, transport=transport)
    try:
        with pytest.raises(GatewayUnavailable, match="local qualification"):
            await client.discover()
    finally:
        await client.close()
    client = ProtocolClient(local, CLIENT, keys, transport=transport, allow_local_qualification=True)
    try:
        assert (await client.discover()).qualification
    finally:
        await client.close()
    with pytest.raises(ValueError, match="loopback"):
        ProtocolClient(BASE, CLIENT, keys, allow_local_qualification=True)


@pytest.mark.parametrize("public,gateway", [
    ("https://moyai.example.com", "https://localhost:45443"),
    ("https://localhost:45444", "https://gateway.example.com"),
])
def test_qualification_settings_reject_nonlocal_application_urls(public, gateway):
    from moyai.settings import Settings
    with pytest.raises(ValueError, match="loopback"):
        Settings(
            _env_file=None, gateway_connection_mode="connected",
            gateway_connection_base_url=gateway, public_url=public,
            gateway_connection_qualification="local",
        )


def test_workflow_payload_resolves_grant_without_identity_lookup_namespace(monkeypatch):
    import sys

    from pydantic import TypeAdapter

    from moyai.contracts import PreparedTurn, RunScope
    from moyai.product_grant import ProductGrant

    binding = Binding(session_id=uuid4(), grant_id=uuid4(), context_id="a" * 64, revision=1)
    prepared = PreparedTurn(
        scope=RunScope(session_id="chat", turn_id="turn", actor_id="user", model="alias",
                       product_grant=ProductGrant("user", "version", binding)),
        prompt="Safe test input.",
    )
    adapter = TypeAdapter(PreparedTurn)
    wire = adapter.dump_json(prepared)
    # Temporal passes through execution contracts without importing storage
    # modules into its workflow sandbox.
    monkeypatch.delitem(sys.modules, "moyai.product_identity")
    assert TypeAdapter(PreparedTurn).validate_json(wire).scope.product_grant == prepared.scope.product_grant
    assert ACCESS.encode() not in wire and REFRESH.encode() not in wire


async def test_draft_uploads_and_delegated_copies_keep_original_gateway_context(runtime, actor, monkeypatch):
    from unittest.mock import AsyncMock

    from test_application_boundaries import sign_in

    from moyai.contracts import NewSession
    from moyai.product_grant import ProductGrant

    child = await runtime.database.create_session(actor, NewSession(visibility="private"))
    binding = Binding(session_id=uuid4(), grant_id=uuid4(), context_id="a" * 64, revision=1)
    authority = AsyncMock(return_value=ProductGrant(actor.id, "version", binding))
    monkeypatch.setattr(runtime.database, "_actor_product_grant", authority)
    async with sign_in(runtime) as client:
        legacy = (await client.post("/api/uploads?name=legacy.txt", content=b"legacy")).json()["id"]
        runtime.settings.gateway_connection_mode = "connected"
        uploaded = await client.post("/api/uploads?name=team-a.txt", content=b"team A draft")
        assert uploaded.status_code == 201
        first = uploaded.json()["id"]
        assert (await client.get("/api/uploads/" + first)).content == b"team A draft"
        async with runtime.database.sessions.begin() as db:
            copied = (await runtime.database.swarms.copy_uploads(db, actor, [first], child.id))[0]
            await runtime.database.connected_upload(db, copied, actor)

        authority.return_value = ProductGrant(actor.id, "version", binding.model_copy(update={"context_id": "b" * 64}))
        assert (await client.get("/api/uploads/" + first)).status_code == 404
        assert (await client.get("/api/uploads/" + copied)).status_code == 404
        async with runtime.database.sessions.begin() as db:
            with pytest.raises(HTTPException):
                await runtime.database.swarms.copy_uploads(db, actor, [first], child.id)

        # A new login in the original context can retain its draft; another
        # login or token rotation must not select a different data scope.
        authority.return_value = ProductGrant(actor.id, "version", binding.model_copy(update={
            "session_id": uuid4(), "grant_id": uuid4(),
        }))
        assert (await client.get("/api/uploads/" + first)).status_code == 200
        assert (await client.get("/api/uploads/" + legacy)).status_code == 404


async def test_resource_authority_is_rechecked_after_dns_before_dispatch(keys, monkeypatch):
    from moyai.connected_apps.transport import GatewayTransport

    transport = GatewayTransport(BASE)
    await transport.transport.aclose()
    dispatched = []
    allowed = True

    async def resolve(*args, **kwargs):
        nonlocal allowed
        allowed = False  # Logout/Stop arrives while DNS is in progress.
        return [(2, 1, 6, "", ("127.0.0.1", 443))]

    async def authorize():
        if not allowed:
            raise GrantRevoked()

    async def upstream(request):
        dispatched.append(request)
        return httpx.Response(200, json={})

    monkeypatch.setattr(asyncio.get_running_loop(), "getaddrinfo", resolve)
    transport.transport = httpx.MockTransport(upstream)
    client = ProtocolClient(BASE, CLIENT, keys, transport=transport)
    try:
        with pytest.raises(GrantRevoked):
            await client.resource(
                "POST", "/mcp-rest/tools/call", SecretStr(ACCESS),
                body={"arguments": {}}, authorize=authorize,
            )
        assert dispatched == []
    finally:
        await client.close()


async def test_expired_browser_transactions_are_erased_without_consuming_live_signins(persistence):
    sessions, authority, _ = persistence
    async with sessions.begin() as db:
        expired, _, _ = await authority.begin(db, return_path="/")
        await db.execute(text(
            f"UPDATE {authority.table('gateway_login_transactions')} SET expires_at=0"
        ))
        state, browser, _ = await authority.begin(db, return_path="/")
        await authority.expire_transactions(db)
    async with sessions.begin() as db:
        remaining = await db.scalar(text(
            f"SELECT count(*) FROM {authority.table('gateway_login_transactions')}"
        ))
        assert remaining == 1 and state != expired
        assert (await authority.consume(db, state, browser)).return_path == "/"
