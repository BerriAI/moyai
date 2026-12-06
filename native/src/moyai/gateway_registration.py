"""Register an installation with LiteLLM once, before enabling browser sign-in."""

from __future__ import annotations

import argparse
import asyncio
from urllib.parse import urlsplit

import httpx
from pydantic import BaseModel, ConfigDict, Field, model_validator


class _Discovery(BaseModel):
    issuer: str
    resource: str
    authorization_endpoint: str
    dpop_signing_alg_values_supported: list[str]


class GatewayRegistration(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, hide_input_in_errors=True)

    gateway: str
    callback: str
    issuer: str
    authorize: str
    client_id: str = Field(min_length=1, max_length=16384)

    @model_validator(mode="after")
    def check_destination(self) -> GatewayRegistration:
        issuer = urlsplit(self.issuer)
        endpoint = urlsplit(self.authorize)
        local = issuer.scheme == "http" and issuer.hostname in {"127.0.0.1", "::1", "localhost"}
        if (
            not issuer.hostname or issuer.username is not None or issuer.password is not None
            or not (issuer.scheme == "https" or local)
            or issuer.query or issuer.fragment or endpoint.query or endpoint.fragment
            or (issuer.scheme, issuer.netloc) != (endpoint.scheme, endpoint.netloc)
            or not self.authorize.startswith(self.issuer.rstrip("/") + "/")
        ):
            raise ValueError("Invalid gateway sign-in destination.")
        return self


def callback_url(public_url: str) -> str:
    return public_url.rstrip("/") + "/auth/litellm/callback"


async def register(client: httpx.AsyncClient, gateway: str, callback: str) -> GatewayRegistration:
    discovery = await client.get(gateway + "/.well-known/litellm-cli-auth")
    discovery.raise_for_status()
    metadata = _Discovery.model_validate_json(discovery.content)
    issuer = metadata.issuer.rstrip("/")
    if metadata.resource.rstrip("/") != issuer or "ES256" not in metadata.dpop_signing_alg_values_supported:
        raise ValueError("The gateway does not support key-bound sign-in for this resource.")
    response = await client.post(gateway + "/register", json={"redirect_uris": [callback]})
    response.raise_for_status()
    return GatewayRegistration(
        gateway=gateway, callback=callback, issuer=issuer,
        authorize=metadata.authorization_endpoint, client_id=response.json()["client_id"],
    )


async def _setup(gateway: str, moyai: str) -> None:
    async with httpx.AsyncClient(timeout=20) as client:
        registration = await register(client, gateway.rstrip("/").removesuffix("/v1"), callback_url(moyai))
    print(registration.model_dump_json())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gateway", required=True, help="LiteLLM API base")
    parser.add_argument("--moyai", required=True, help="Moyai public URL including any path prefix")
    args = parser.parse_args()
    asyncio.run(_setup(args.gateway, args.moyai))
