"""Pinned HTTPS egress for one operator-configured Gateway.

The logical URL is signed before DNS pinning. Host/SNI stay canonical, proxy
environment variables and redirects are disabled, and transport retries are zero.
"""

from __future__ import annotations

import asyncio
import socket
import ssl
from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path
from urllib.parse import urlsplit

import httpx2 as httpx

from .contracts import canonical_base

MAX_RESPONSE_BYTES = 64 * 1024 * 1024
AUTHORIZE_EXTENSION = "moyai_gateway_authorize"


class _BoundedStream(httpx.AsyncByteStream):
    def __init__(self, stream: httpx.AsyncByteStream, limit: int):
        self.stream, self.limit = stream, limit

    async def __aiter__(self) -> AsyncIterator[bytes]:
        received = 0
        async for chunk in self.stream:
            received += len(chunk)
            if received > self.limit:
                raise httpx.ReadError("The Gateway response exceeded its size limit.")
            yield chunk

    async def aclose(self) -> None:
        await self.stream.aclose()


class GatewayTransport(httpx.AsyncBaseTransport):
    def __init__(
        self, base_url: str, *, ca_bundle: Path | None = None,
        authorize: Callable[[], Awaitable[None]] | None = None,
    ):
        self.base = httpx.URL(canonical_base(base_url))
        self.authorize = authorize
        context = ssl.create_default_context(cafile=str(ca_bundle) if ca_bundle else None)
        self.transport = httpx.AsyncHTTPTransport(
            verify=context, trust_env=False, retries=0,
            limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
        )

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        if (request.url.scheme, request.url.host, request.url.port) != (
            self.base.scheme, self.base.host, self.base.port,
        ):
            raise httpx.ConnectError("Gateway requests must stay on the paired origin.")
        # Metadata uses RFC 8414 insertion and is outside the resource mount.
        metadata_path = "/.well-known/oauth-authorization-server" + self.base.path.rstrip("/")
        if (
            request.url.path != metadata_path
            and not request.url.path.startswith(self.base.path.rstrip("/") + "/")
        ):
            raise httpx.ConnectError("Gateway requests must stay on the paired mount.")
        async with asyncio.timeout(10):
            addresses = await asyncio.get_running_loop().getaddrinfo(
                self.base.host, self.base.port or 443, type=socket.SOCK_STREAM,
            )
        hosts = list(dict.fromkeys(str(item[4][0]) for item in addresses))
        if not hosts:
            raise httpx.ConnectError("Could not resolve the configured Gateway.")
        # The operator has explicitly approved this origin, including private
        # addresses. Do not permit caller-selected origins or a second DNS lookup.
        headers = request.headers.copy()
        headers["Host"] = urlsplit(str(self.base)).netloc
        extensions = dict(request.extensions)
        authorize = extensions.pop(AUTHORIZE_EXTENSION, None)
        pinned = httpx.Request(
            request.method, request.url.copy_with(host=hosts[0]), headers=headers,
            stream=request.stream, extensions={**extensions, "sni_hostname": self.base.host},
        )
        if self.authorize is not None:
            await self.authorize()
        if authorize is not None:
            # Per-request authority stays local and is checked again after DNS.
            # Never retain a user's callback on a shared transport instance.
            await authorize()
        response = await self.transport.handle_async_request(pinned)
        if response.headers.get("content-encoding", "identity").lower() != "identity":
            await response.aclose()
            raise httpx.ReadError("The Gateway must support uncompressed responses.")
        if not isinstance(response.stream, httpx.AsyncByteStream):
            raise httpx.ReadError("The Gateway response is not an asynchronous stream.")
        response.stream = _BoundedStream(response.stream, MAX_RESPONSE_BYTES)
        return response

    async def aclose(self) -> None:
        await self.transport.aclose()
