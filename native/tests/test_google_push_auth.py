"""Real Google JWT verification and HTTP caching with an offline cert transport."""

from __future__ import annotations

import asyncio
import io
import json
import threading
import time
import traceback
from collections import deque
from datetime import UTC, datetime, timedelta
from email.utils import formatdate
from http.client import HTTPResponse as SocketResponse
from socket import socket
from typing import cast

import pytest
import requests
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from google.auth import _helpers, crypt, jwt
from requests.adapters import HTTPAdapter
from urllib3.response import HTTPResponse

from moyai import google_push_auth as auth

NOW = datetime(2026, 11, 30, 12, tzinfo=UTC)
AUDIENCE = "https://push.example.test/hooks/google"
ACCOUNT = "push@synthetic-project.iam.gserviceaccount.com"
PRIVATE = "synthetic-private-provider-detail"
KEY_ID = "synthetic-key"


@pytest.fixture(scope="module")
def signing_keys():
    def generate():
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "synthetic-google-push")])
        certificate = (
            x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(NOW - timedelta(days=1)).not_valid_after(NOW + timedelta(days=30))
            .sign(key, hashes.SHA256()).public_bytes(serialization.Encoding.PEM).decode()
        )
        pem = key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption(),
        )
        return crypt.RSASigner.from_string(pem, key_id=KEY_ID), certificate

    return generate(), generate()


@pytest.fixture
def claims():
    return {
        "iss": "https://accounts.google.com", "aud": AUDIENCE,
        "iat": int(NOW.timestamp()) - 60, "exp": int(NOW.timestamp()) + 600,
        "sub": "synthetic-subject", "email": ACCOUNT, "email_verified": True,
    }


@pytest.fixture
def provider(monkeypatch, signing_keys, claims):
    class Certificates:
        def __init__(self):
            self.responses = deque()
            self.calls = []
            self.connections = []
            self.on_request = None
            self.request = auth._CertificateRequest()

        def token(self, *, fields=None, remove=(), signer=None, header=None):
            payload = claims | (fields or {})
            for field in remove:
                payload.pop(field)
            return jwt.encode(
                signer or signing_keys[0][0], payload, header=header, key_id=(header or {}).get("kid"),
            ).decode()

        def add(self, *, data=None, status=200, headers=None, body=None):
            if body is None:
                body = json.dumps(data if data is not None else {KEY_ID: signing_keys[0][1]}).encode()
            fields = {
                "date": formatdate(usegmt=True), "cache-control": "public, max-age=3600",
                "content-type": "application/json", "content-length": str(len(body)), **(headers or {}),
            }
            wire = (
                f"HTTP/1.1 {status} Synthetic\r\n"
                + "".join(f"{key}: {value}\r\n" for key, value in fields.items() if value is not None)
                + "\r\n"
            ).encode() + body

            class Socket:
                def makefile(self, *args, **kwargs):
                    return io.BytesIO(wire)

            # Use real HTTP EOF/close semantics, which CacheControl needs to
            # commit a completely consumed response to its cache.
            original = SocketResponse(cast(socket, Socket()))
            original.begin()
            self.responses.append(HTTPResponse(
                body=original, original_response=original, status=status, preload_content=False,
                request_method="GET", headers=dict(original.headers),
            ))

        def urlopen(self, **kwargs):
            self.calls.append(kwargs | {"thread": threading.get_ident()})
            if self.on_request:
                self.on_request()
            response = self.responses.popleft()
            if isinstance(response, Exception):
                raise response
            return response

        async def verify(self, *, token=None, authorization=None, audience=AUDIENCE, service_account=ACCOUNT):
            return await auth.verify(
                authorization if authorization is not None else "Bearer " + (token or self.token()),
                audience=audience, service_account=service_account,
            )

    backend = Certificates()

    def connection(adapter, request, verify, proxies=None, cert=None):
        backend.connections.append((request.url, verify, proxies, cert))
        return backend

    # Replace only socket-facing transport. Requests, CacheControl and Google's
    # certificate parsing/signature/claim validation all execute unchanged.
    monkeypatch.setattr(HTTPAdapter, "get_connection_with_tls_context", connection)
    monkeypatch.setattr(auth, "_request", backend.request)
    monkeypatch.setattr(_helpers, "utcnow", lambda: NOW.replace(tzinfo=None))
    yield backend
    backend.request.session.close()


@pytest.mark.parametrize("issuer", ["https://accounts.google.com", "accounts.google.com"])
async def test_real_signed_google_token_and_exact_service_account(provider, issuer):
    provider.add()
    assert await provider.verify(token=provider.token(fields={"iss": issuer})) is None
    call, = provider.calls
    assert call["method"] == "GET" and call["url"] == "/oauth2/v1/certs"
    assert call["body"] is None and call["redirect"] is False
    assert call["timeout"].connect_timeout == auth.FETCH_TIMEOUT_SECONDS
    assert call["timeout"].read_timeout == auth.FETCH_TIMEOUT_SECONDS
    assert call["retries"].total == 0
    assert call["thread"] != threading.get_ident()
    assert "Authorization" not in call["headers"] and "Cookie" not in call["headers"]
    assert provider.connections == [(auth.CERTIFICATES_URL, True, {}, None)]


@pytest.mark.parametrize("fields,remove", [
    ({"aud": AUDIENCE + "/"}, ()),
    ({"aud": [AUDIENCE, "https://other.example.test"]}, ()),
    ({}, ("aud",)),
    ({"iss": "https://attacker.example.test"}, ()),
    ({}, ("iss",)),
    ({"exp": int(NOW.timestamp()) - 1}, ()),
    ({"iat": int(NOW.timestamp()) + 1}, ()),
    ({"exp": "not-a-timestamp"}, ()),
    ({}, ("exp",)),
    ({}, ("iat",)),
    ({"email": "other@synthetic-project.iam.gserviceaccount.com"}, ()),
    ({"email": ACCOUNT.upper()}, ()),
    ({"email": ACCOUNT + " "}, ()),
    ({}, ("email",)),
    ({"email_verified": False}, ()),
    ({"email_verified": "true"}, ()),
    ({"email_verified": 1}, ()),
    ({}, ("email_verified",)),
])
async def test_signed_token_claims_are_rejected_by_real_validator_or_exact_identity(provider, fields, remove):
    provider.add()
    with pytest.raises(auth.PushAuthenticationError, match="^Google push authentication failed\\.$"):
        await provider.verify(token=provider.token(fields=fields, remove=remove))
    assert len(provider.calls) == 1


async def test_signature_forgery_unknown_key_and_untrusted_key_url_do_not_authenticate(provider, signing_keys):
    provider.add()
    tokens = [
        provider.token(signer=signing_keys[1][0]),
        provider.token(header={"kid": PRIVATE, "jku": "https://attacker.example.test/keys"}),
    ]
    for token in tokens:
        with pytest.raises(auth.PushAuthenticationError) as failure:
            await provider.verify(token=token)
        rendered = "".join(traceback.format_exception(failure.value))
        assert PRIVATE not in rendered and token not in rendered and ACCOUNT not in rendered
    # Unknown token key IDs cannot force a fetch per token or redirect key lookup.
    assert len(provider.calls) == 1
    assert {row[0] for row in provider.connections} == {auth.CERTIFICATES_URL}


@pytest.mark.parametrize("authorization", [
    "", "Basic abc", "Bearer ", "Bearer a.b", "Bearer a.b.c.d",
    "Bearer a.b.c ", " Bearer a.b.c", "Bearer  a.b.c", "Bearer a.b.c\n",
    "Bearer a.b.c, Bearer a.b.c", "Bearer ä.b.c",
    "Bearer " + "a" * auth.MAX_TOKEN_CHARS + ".b.c",
])
async def test_bad_header_or_token_shape_rejected_before_network(provider, authorization):
    with pytest.raises(auth.PushAuthenticationError):
        await provider.verify(authorization=authorization)
    assert not provider.calls


@pytest.mark.parametrize("token", ["a.b.c", "W10.e30.AA", "e30.W10.AA"])
async def test_malformed_jwt_is_sanitized_by_real_sdk(provider, token):
    provider.add()
    with pytest.raises(auth.PushAuthenticationError):
        await provider.verify(token=token)


@pytest.mark.parametrize("configuration", [
    {"audience": ""}, {"audience": " " + AUDIENCE}, {"audience": "a" * 2049},
    {"service_account": ""}, {"service_account": ACCOUNT + " "}, {"service_account": "a" * 321},
])
async def test_missing_or_malformed_host_configuration_is_unavailable_without_network(provider, configuration):
    with pytest.raises(auth.PushAuthenticationUnavailable):
        await provider.verify(**configuration)
    assert not provider.calls


async def test_concurrent_validations_share_cert_fetch_but_revalidate_token_expiry(provider, monkeypatch):
    provider.add()
    token = provider.token()
    await asyncio.gather(*(provider.verify(token=token) for _ in range(10)))
    assert len(provider.calls) == 1
    monkeypatch.setattr(_helpers, "utcnow", lambda: (NOW + timedelta(hours=1)).replace(tzinfo=None))
    with pytest.raises(auth.PushAuthenticationError):
        await provider.verify(token=token)
    assert len(provider.calls) == 1


async def test_http_expiry_revalidates_and_rotates_google_certificate(provider, signing_keys):
    provider.add(headers={"date": formatdate(time.time() - 7200, usegmt=True), "etag": '"old-key"'})
    await provider.verify()
    provider.add(data={KEY_ID: signing_keys[1][1]}, headers={"etag": '"new-key"'})
    await provider.verify(token=provider.token(signer=signing_keys[1][0]))
    assert len(provider.calls) == 2
    assert provider.calls[1]["headers"]["If-None-Match"] == '"old-key"'
    with pytest.raises(auth.PushAuthenticationError):
        await provider.verify()
    assert len(provider.calls) == 2


async def test_http_no_store_is_respected(provider):
    provider.add(headers={"cache-control": "no-store"})
    provider.add(headers={"cache-control": "no-store"})
    await provider.verify()
    await provider.verify()
    assert len(provider.calls) == 2


async def test_auth_scheme_is_case_insensitive_but_account_and_audience_are_not_normalized(provider):
    provider.add()
    await provider.verify(authorization="bearer " + provider.token())


@pytest.mark.parametrize("failure", ["timeout", "tls", "redirect", "http", "json", "empty", "pem", "size"])
async def test_certificate_failures_are_sanitized_unavailable_and_not_cached(provider, failure):
    if failure == "timeout":
        provider.responses.append(requests.ReadTimeout(PRIVATE))
    elif failure == "tls":
        provider.responses.append(requests.exceptions.SSLError(PRIVATE))
    elif failure == "redirect":
        provider.add(status=302, headers={"location": "https://attacker.example.test/"})
    elif failure == "http":
        provider.add(status=503, body=PRIVATE.encode())
    elif failure == "json":
        provider.add(body=PRIVATE.encode())
    elif failure == "empty":
        provider.add(data={})
    elif failure == "pem":
        provider.add(data={KEY_ID: PRIVATE})
    else:
        provider.add(body=b"x" * (auth.MAX_CERTIFICATE_BYTES + 1), headers={"content-length": None})
    with pytest.raises(auth.PushAuthenticationUnavailable) as failed:
        await provider.verify()
    assert PRIVATE not in "".join(traceback.format_exception(failed.value))
    assert str(failed.value) == "Google push authentication is temporarily unavailable."
    provider.add()
    await provider.verify()
    assert len(provider.calls) == 2


async def test_oversized_content_length_is_rejected_before_body_read(provider):
    provider.add(headers={"content-length": str(auth.MAX_CERTIFICATE_BYTES + 1)})
    with pytest.raises(auth.PushAuthenticationUnavailable):
        await provider.verify()
    assert len(provider.calls) == 1


async def test_expired_certificate_cache_cannot_authorize_during_outage(provider):
    provider.add(headers={"date": formatdate(time.time() - 7200, usegmt=True), "etag": '"old-key"'})
    await provider.verify()
    provider.add(status=503)
    with pytest.raises(auth.PushAuthenticationUnavailable):
        await provider.verify()
    assert len(provider.calls) == 2


async def test_busy_certificate_transport_has_bounded_wait_without_network(provider, monkeypatch):
    monkeypatch.setattr(auth, "FETCH_TIMEOUT_SECONDS", 0.01)
    with provider.request.lock, pytest.raises(auth.PushAuthenticationUnavailable):
        await provider.verify()
    assert not provider.calls


async def test_slow_certificate_fetch_does_not_block_loop_and_has_caller_deadline(provider, monkeypatch):
    started, release, finished = threading.Event(), threading.Event(), threading.Event()

    def block():
        started.set()
        try:
            assert release.wait(5)
        finally:
            finished.set()

    provider.add()
    provider.on_request = block
    monkeypatch.setattr(auth, "VERIFY_TIMEOUT_SECONDS", 0.1)
    pending = asyncio.create_task(provider.verify())
    try:
        assert await asyncio.to_thread(started.wait, 2)
        with pytest.raises(auth.PushAuthenticationUnavailable):
            await pending
        assert not finished.is_set()
    finally:
        release.set()
        assert await asyncio.to_thread(finished.wait, 2)
        assert await asyncio.to_thread(provider.request.lock.acquire, timeout=2)
        provider.request.lock.release()


async def test_cancellation_propagates(provider, monkeypatch):
    started, release, finished = threading.Event(), threading.Event(), threading.Event()

    def block():
        started.set()
        try:
            assert release.wait(5)
        finally:
            finished.set()

    provider.add()
    provider.on_request = block
    pending = asyncio.create_task(provider.verify())
    try:
        assert await asyncio.to_thread(started.wait, 2)
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
    finally:
        release.set()
        assert await asyncio.to_thread(finished.wait, 2)
        assert await asyncio.to_thread(provider.request.lock.acquire, timeout=2)
        provider.request.lock.release()
