"""The broker's OAuth client. No browser or workflow receives its credentials."""

from __future__ import annotations

import hmac
import re
import time
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlencode, urlsplit, urlunsplit

import httpx2 as httpx
from pydantic import SecretStr, ValidationError

from .contracts import (
    MAX_LOGIN_SECONDS,
    SCOPES,
    Capability,
    GatewayIdentity,
    Pairing,
    Tokens,
    canonical_base,
)
from .keys import InstallationKeys, digest, thumbprint
from .transport import AUTHORIZE_EXTENSION, GatewayTransport

ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"


class GatewayUnavailable(RuntimeError):
    """Safe diagnostic; never expose an HTTP exception's request or body."""


class GatewayDenied(RuntimeError):
    def __init__(self, status: int):
        self.status = status
        super().__init__(f"Gateway denied the operation (HTTP {status}).")


class ProtocolClient:
    def __init__(
        self, base_url: str, client_id: str, keys: InstallationKeys, *,
        ca_bundle: Path | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        allow_local_qualification: bool = False,
    ):
        self.base = canonical_base(base_url)
        if allow_local_qualification and urlsplit(self.base).hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise ValueError("Gateway qualification requires a loopback URL.")
        self.allow_local_qualification = allow_local_qualification
        self.client_id, self.keys = client_id, keys
        self.protocol_nonces: dict[str, str] = {}
        self.resource_nonce: str | None = None
        self.client = httpx.AsyncClient(
            transport=transport or GatewayTransport(self.base, ca_bundle=ca_bundle),
            timeout=httpx.Timeout(20, connect=10), follow_redirects=False, trust_env=False,
            headers={"Accept-Encoding": "identity"},
        )

    async def close(self) -> None:
        await self.client.aclose()

    async def discover(self) -> Capability:
        base = urlsplit(self.base)
        url = urlunsplit((base.scheme, base.netloc,
                         "/.well-known/oauth-authorization-server" + base.path, "", ""))
        try:
            response = await self.client.get(url)
            self._status(response)
            if len(response.content) > 65536:
                raise ValueError
            capability = Capability.model_validate(response.json()["connected_apps"])
            if capability.issuer != self.base:
                raise ValueError
            self._validate_capability(capability)
            return capability
        except (httpx.HTTPError, KeyError, ValueError):
            raise GatewayUnavailable("The Gateway does not advertise a supported connected-app capability.") from None

    @staticmethod
    def _status(response: httpx.Response) -> None:
        if response.status_code >= 500 or response.is_redirect:
            raise GatewayUnavailable("Gateway authority is unavailable.")
        if not response.is_success:
            raise GatewayDenied(response.status_code)

    async def _form(self, endpoint: str, fields: dict[str, str]) -> httpx.Response:
        if endpoint not in {self.base + path for path in ("/token", "/revoke", "/connected_apps/pairing/verify")}:
            raise GatewayUnavailable("Unsupported Gateway protocol endpoint.")
        nonce = self.protocol_nonces.get(endpoint)
        try:
            for attempt in range(2):
                # Both assertion and proof are regenerated, including after a nonce challenge.
                response = await self.client.post(
                    endpoint, data={
                        **fields, "client_id": self.client_id, "client_assertion_type": ASSERTION_TYPE,
                        "client_assertion": self.keys.client_assertion(self.client_id, self.base),
                    },
                    headers={"DPoP": self.keys.proof("POST", endpoint, nonce=nonce)},
                )
                if len(response.content) > 65536:
                    raise ValueError
                received = response.headers.get_list("DPoP-Nonce")
                challenge = response.json() if response.status_code == 400 else None
                if (
                    attempt == 0 and response.status_code == 400 and len(received) == 1
                    and 0 < len(received[0]) <= 1024
                    and isinstance(challenge, dict) and challenge.get("error") == "use_dpop_nonce"
                ):
                    nonce = received[0]
                    self.protocol_nonces[endpoint] = nonce
                    continue
                self._status(response)
                return response
        except (httpx.HTTPError, ValueError):
            raise GatewayUnavailable("Could not complete the Gateway exchange. Sign in again if needed.") from None
        raise GatewayUnavailable("The Gateway nonce challenge could not be completed.")

    def resource_headers(self, method: str, target: str, access: SecretStr) -> dict[str, str]:
        token = access.get_secret_value()
        return {
            "Authorization": "DPoP " + token,
            "DPoP": self.keys.proof(method, target, access_token=token, nonce=self.resource_nonce),
        }

    def resource_challenge(self, response: httpx.Response) -> bool:
        """Only a Gateway pre-dispatch challenge can authorize a fresh proof."""
        nonces = response.headers.get_list("DPoP-Nonce")
        markers = response.headers.get_list("x-litellm-connected-app-admission")
        challenges = response.headers.get_list("WWW-Authenticate")
        if (
            response.status_code != 401 or markers != ["denied"] or len(nonces) != 1
            or not 1 <= len(nonces[0]) <= 1024
            or any(ord(char) < 33 or ord(char) > 126 for char in nonces[0])
            or len(challenges) != 1
            or re.fullmatch(
                r'DPoP\s+error="use_dpop_nonce"(?:,\s*algs="ES256")?', challenges[0], flags=re.IGNORECASE,
            ) is None
        ):
            return False
        self.resource_nonce = nonces[0]
        return True

    async def resource(
        self, method: str, path: str, access: SecretStr, *, limit: int = 65536,
        body: dict | None = None, params: dict[str, str | int] | None = None,
        authorize: Callable[[], Awaitable[None]] | None = None,
    ) -> httpx.Response:
        """Bounded resource exchange; only reads can repeat a proven nonce denial.

        Paid and mutating operations never repeat here. Enable their optional
        nonce retry only after all deployed Gateway forwarding paths qualify.
        """
        if method not in {"GET", "POST"} or not path.startswith("/") or path.startswith("//"):
            raise GatewayUnavailable("Unsupported Gateway resource request.")
        target = self.base + path
        try:
            for attempt in range(2):
                if authorize is not None:
                    await authorize()
                async with self.client.stream(
                    method, target, headers=self.resource_headers(method, target, access),
                    json=body, params=params, extensions={AUTHORIZE_EXTENSION: authorize},
                ) as response:
                    challenged = self.resource_challenge(response)
                    if challenged and method == "GET" and attempt == 0:
                        continue
                    if challenged:
                        # A valid nonce challenge is not evidence of an invalid
                        # login. Preserve the grant without replaying a write.
                        raise GatewayUnavailable("The Gateway requires a new proof; this request was not repeated.")
                    self._status(response)
                    content = bytearray()
                    async for chunk in response.aiter_bytes():
                        content.extend(chunk)
                        if len(content) > limit:
                            raise GatewayUnavailable("The Gateway response exceeds its size limit.")
                    result = httpx.Response(response.status_code, content=bytes(content), headers=response.headers)
                if authorize is not None:
                    await authorize()
                return result
        except httpx.HTTPError:
            raise GatewayUnavailable("The Gateway resource outcome could not be confirmed.") from None
        raise GatewayUnavailable("The Gateway nonce challenge could not be completed.")

    async def pair(self) -> Pairing:
        discovered = await self.discover()
        try:
            response = await self._form(discovered.pairing_verification_endpoint, {
                "installation_id": str(self.keys.installation_id), "protocol_version": "1",
            })
            pairing = Pairing.model_validate(response.json())
            if (
                pairing.connected_apps != discovered or pairing.client_id != self.client_id
                or pairing.installation_id != self.keys.installation_id
            ):
                raise ValueError
            return pairing
        except (ValueError, ValidationError):
            raise GatewayUnavailable("Gateway pairing did not match this installation.") from None

    def authorization_url(
        self, pairing: Pairing, *, redirect_uri: str, state: str, verifier: str,
    ) -> str:
        self.validate_pairing(pairing)
        return pairing.connected_apps.authorization_endpoint + "?" + urlencode({
            "response_type": "code", "client_id": self.client_id, "redirect_uri": redirect_uri,
            "resource": self.base, "scope": " ".join(SCOPES), "state": state,
            "code_challenge": digest(verifier.encode("ascii")), "code_challenge_method": "S256",
            "dpop_jkt": thumbprint(self.keys.dpop),
        })

    def validate_pairing(self, pairing: Pairing) -> None:
        self._validate_capability(pairing.connected_apps)
        if (
            pairing.client_id != self.client_id or pairing.installation_id != self.keys.installation_id
            or pairing.connected_apps.issuer != self.base
        ):
            raise GatewayUnavailable("The saved Gateway pairing does not match this installation.")

    def _validate_capability(self, capability: Capability) -> None:
        if capability.qualification and not self.allow_local_qualification:
            raise GatewayUnavailable("This Gateway is only available for local qualification.")

    async def redeem(
        self, pairing: Pairing, *, code: SecretStr, verifier: SecretStr, redirect_uri: str,
    ) -> Tokens:
        self.validate_pairing(pairing)
        started = time.time()
        response = await self._form(pairing.connected_apps.token_endpoint, {
            "grant_type": "authorization_code", "code": code.get_secret_value(),
            "code_verifier": verifier.get_secret_value(), "redirect_uri": redirect_uri, "resource": self.base,
        })
        return self._tokens(response, latest_deadline=started + MAX_LOGIN_SECONDS)

    async def refresh(self, pairing: Pairing, refresh: SecretStr, *, deadline: datetime) -> Tokens:
        self.validate_pairing(pairing)
        response = await self._form(pairing.connected_apps.token_endpoint, {
            "grant_type": "refresh_token", "refresh_token": refresh.get_secret_value(), "resource": self.base,
        })
        tokens = self._tokens(response, latest_deadline=deadline.timestamp())
        if not hmac.compare_digest(tokens.refresh_token.get_secret_value(), refresh.get_secret_value()):
            raise GatewayUnavailable("Gateway changed a nonrotating refresh credential.")
        return tokens

    @staticmethod
    def _tokens(response: httpx.Response, *, latest_deadline: float) -> Tokens:
        try:
            tokens = Tokens.model_validate(response.json())
            if not time.time() < tokens.grant_expires_at.timestamp() <= latest_deadline:
                raise ValueError
            return tokens
        except (ValueError, ValidationError):
            raise GatewayUnavailable("Gateway returned an invalid credential response.") from None

    async def identity(self, pairing: Pairing, tokens: Tokens) -> GatewayIdentity:
        return await self.identity_access(pairing, tokens.access_token, deadline=tokens.grant_expires_at)

    async def identity_access(
        self, pairing: Pairing, access: SecretStr, *, deadline: datetime,
        authorize: Callable[[], Awaitable[None]] | None = None,
    ) -> GatewayIdentity:
        self.validate_pairing(pairing)
        endpoint = pairing.connected_apps.identity_endpoint
        try:
            response = await self.resource(
                "GET", endpoint.removeprefix(self.base), access, authorize=authorize,
            )
            identity = GatewayIdentity.model_validate(response.json())
            if (
                identity.issuer != self.base
                or identity.gateway_instance_id != pairing.connected_apps.gateway_instance_id
                or identity.grant_expires_at != deadline
                or identity.grant_expires_at <= datetime.now(UTC)
            ):
                raise ValueError
            return identity
        except (httpx.HTTPError, ValueError):
            raise GatewayUnavailable("Gateway identity did not match the paired authority.") from None

    async def revoke(self, pairing: Pairing, refresh: SecretStr) -> None:
        self.validate_pairing(pairing)
        await self._form(pairing.connected_apps.revocation_endpoint, {
            "token": refresh.get_secret_value(), "token_type_hint": "refresh_token",
        })
