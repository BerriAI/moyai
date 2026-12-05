"""Authenticate Google Pub/Sub push tokens without loading user credentials."""

from __future__ import annotations

import asyncio
import json
import re
import threading
from collections.abc import Mapping
from typing import Any

import requests
from cachecontrol import CacheControl
from cachecontrol.cache import DictCache
from google.auth import crypt, exceptions, transport
from google.oauth2 import id_token

CERTIFICATES_URL = "https://www.googleapis.com/oauth2/v1/certs"
MAX_TOKEN_CHARS = 16_384
MAX_CERTIFICATE_BYTES = 128 * 1024
VERIFY_TIMEOUT_SECONDS = 10
FETCH_TIMEOUT_SECONDS = 5
_BEARER = re.compile(r"(?i:Bearer) ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)")
_INVALID = "Google push authentication failed."
_UNAVAILABLE = "Google push authentication is temporarily unavailable."


class PushAuthenticationError(Exception):
    """Missing or invalid push credentials; the receiver should return 401."""


class PushAuthenticationUnavailable(Exception):
    """Verification could not finish; the receiver should return 503 for retry."""


class _CertificateResponse(transport.Response):
    def __init__(self, body: bytes):
        self.body = body

    @property
    def status(self) -> int:
        return 200

    @property
    def headers(self) -> Mapping[str, str]:
        return {"content-type": "application/json"}

    @property
    def data(self) -> bytes:
        return self.body


class _CertificateRequest(transport.Request):
    """The SDK's trusted HTTP boundary, with one URL and an HTTP-aware cache."""

    def __init__(self) -> None:
        self.cache = DictCache()
        self.session = CacheControl(requests.Session(), cache=self.cache)
        self.session.trust_env = False
        # Session/certificate-cache access is serialized, including a cold miss.
        # The lock lives in worker threads, never on the event loop.
        self.lock = threading.Lock()

    def __call__(
        self, url: str, method: str = "GET", body: bytes | None = None,
        headers: Mapping[str, str] | None = None, timeout: float | None = None, **kwargs: Any,
    ) -> transport.Response:
        if url != CERTIFICATES_URL or method != "GET" or body is not None:
            raise PushAuthenticationUnavailable(_UNAVAILABLE)
        if not self.lock.acquire(timeout=FETCH_TIMEOUT_SECONDS):
            raise PushAuthenticationUnavailable(_UNAVAILABLE)
        try:
            # No JWT, callback headers, cookies or application credentials are
            # forwarded. CacheControl handles freshness and key revalidation.
            with self.session.get(
                CERTIFICATES_URL, headers={"Accept": "application/json"},
                timeout=FETCH_TIMEOUT_SECONDS, allow_redirects=False, stream=True,
            ) as response:
                if response.status_code != 200:
                    raise ValueError("Certificate service unavailable.")
                if int(response.headers.get("content-length", "0")) > MAX_CERTIFICATE_BYTES:
                    raise ValueError("Certificate response too large.")
                data = bytearray()
                for chunk in response.iter_content(chunk_size=8192):
                    data.extend(chunk)
                    if len(data) > MAX_CERTIFICATE_BYTES:
                        raise ValueError("Certificate response too large.")
            # Distinguish a broken certificate service from an invalid caller
            # token before the SDK decodes the JWT. Keep its fixed X.509 endpoint.
            certs = json.loads(data)
            if not isinstance(certs, dict) or not 1 <= len(certs) <= 32:
                raise ValueError("Invalid certificate response.")
            for key, certificate in certs.items():
                if not isinstance(key, str) or not key or not isinstance(certificate, str):
                    raise ValueError("Invalid certificate response.")
                crypt.RSAVerifier.from_string(certificate)
            return _CertificateResponse(bytes(data))
        except (requests.RequestException, OSError, ValueError, TypeError, RecursionError):
            self.cache.delete(CERTIFICATES_URL)
            raise PushAuthenticationUnavailable(_UNAVAILABLE) from None
        finally:
            self.lock.release()


_request = _CertificateRequest()


def _verify(token: str, audience: str, service_account: str) -> None:
    try:
        claims = id_token.verify_oauth2_token(token, _request, audience=audience)
        if (
            claims.get("aud") != audience
            or claims.get("email") != service_account
            or claims.get("email_verified") is not True
        ):
            raise PushAuthenticationError(_INVALID)
    except exceptions.TransportError:
        raise PushAuthenticationUnavailable(_UNAVAILABLE) from None
    except (exceptions.GoogleAuthError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
        # SDK failures can contain claims or token fragments. Never release them.
        raise PushAuthenticationError(_INVALID) from None


async def verify(authorization: str, *, audience: str, service_account: str) -> None:
    """Verify each delivery; configuration and the HTTP transport are host-owned."""
    if not isinstance(authorization, str) or len(authorization) > MAX_TOKEN_CHARS + len("Bearer "):
        raise PushAuthenticationError(_INVALID)
    match = _BEARER.fullmatch(authorization)
    if match is None or len(match[1]) > MAX_TOKEN_CHARS:
        raise PushAuthenticationError(_INVALID)
    if (
        not isinstance(audience, str) or not audience or len(audience) > 2048 or audience != audience.strip()
        or not isinstance(service_account, str) or not service_account or len(service_account) > 320
        or service_account != service_account.strip()
    ):
        raise PushAuthenticationUnavailable(_UNAVAILABLE)
    try:
        async with asyncio.timeout(VERIFY_TIMEOUT_SECONDS):
            await asyncio.to_thread(_verify, match[1], audience, service_account)
    except TimeoutError:
        raise PushAuthenticationUnavailable(_UNAVAILABLE) from None
