"""Git and gh for a coding CLI in a session computer: the broker adds the repository connection's credential.

git and gh in the computer send their requests here with the turn's key; the runner passes them on. Each goes
on to GitHub or GitLab with the person's own sign-in there, or else with a token of the workspace connection
selected for the chat, so no token enters the computer. A git request for a repository no selected connection
covers goes on without one, as if git had asked the host itself.
"""

from __future__ import annotations

import base64
import json
import re
from collections.abc import AsyncIterator
from dataclasses import replace
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

import httpx
from app.connector_errors import ConnectorError
from app.db import database as source_database
from app.gitlab_transport import GitLabTransport
from app.repository_identity import canonical_repository_url
from fastapi import APIRouter, HTTPException, Request
from starlette.responses import JSONResponse, PlainTextResponse, Response, StreamingResponse

from .contracts import Grant, RunScope
from .product_github_routing import permits
from .product_gitlab_bootstrap import metadata
from .product_inference_routes import _authorize_broker_scope, _turn

if TYPE_CHECKING:
    from .product_connections import ProductConnections
    from .runtime import Runtime

GITHUB = "https://github.com"
PROVIDERS = {"github": "GitHub", "gitlab": "GitLab"}
TURNED_DOWN = "{} did not accept the connection this chat uses. Reconnect it in Settings."
# All git asks a host over HTTP: what it has, a fetch and a push.
CALLS = ("info/refs", "git-upload-pack", "git-receive-pack")
LENGTH = re.compile(rb"[0-9a-f]{4}")
UPDATE = re.compile(rb"[0-9a-f]+ [0-9a-f]+ ([^\0\n]+)")
# A push option GitLab reads as one about a merge request: it takes `mr` for the name too, and dots and blanks around it.
MERGE_REQUEST = re.compile(rb"[\s.]*(merge_request|mr)\s*\.")
NO_MERGE_REQUEST = b"the GitLab connection this chat uses may not open merge requests: push without merge_request (mr) options"
# A push's ref updates and push options are read into memory up to this size, which is some 8,000 refs.
MAX_HEAD = 1024 * 1024
SENT_ON = ("accept", "content-encoding", "content-length", "content-type", "git-protocol", "user-agent")
API_SENT_ON = ("accept", "content-type", "graphql-features", "user-agent", "x-github-api-version")
# A path GitHub reads one way only, so a request cannot leave its API.
API_PATH = re.compile(r"[A-Za-z0-9_.~:@,+=/-]+")
# git waits this long for a host that is packing a large repository.
TIMEOUT = httpx.Timeout(300, connect=10)


def pkt(line: bytes) -> bytes:
    return b"%04x" % (len(line) + 4) + line


class Head:
    """The start of a push, kept as it is read so that the push can be sent on whole."""

    def __init__(self, body: AsyncIterator[bytes]) -> None:
        self.body, self.sent, self.at = body, bytearray(), 0

    async def read(self, size: int) -> bytes:
        while len(self.sent) < self.at + size:
            if not (chunk := await anext(self.body, b"")):
                raise ValueError("The push ends inside its start.")
            self.sent += chunk
        self.at += size
        return bytes(self.sent[self.at - size:self.at])

    async def section(self) -> list[bytes]:
        """The pkt-lines up to the next flush packet."""
        lines = list[bytes]()
        while (length := await self.read(4)) != b"0000":
            # git's reader also takes capitals and ends a section at 0001 or 0002. Those are refused, so the host
            # reads the lines that are checked here.
            if not LENGTH.fullmatch(length) or int(length, 16) < 4 or self.at + int(length, 16) > MAX_HEAD:
                raise ValueError("Not a pkt-line.")
            lines.append(await self.read(int(length, 16) - 4))
        return lines

    async def whole(self) -> AsyncIterator[bytes]:
        yield bytes(self.sent)
        async for chunk in self.body:
            yield chunk


async def refusal(head: Head) -> Response | None:
    """The answer to a push that carries a merge-request push option, as a result git shows for each ref.

    GitLab opens or changes a merge request for such an option as part of the push, with the rights of the token's
    owner. So a connection that may push and may not open a merge request is held to that here.
    """
    try:
        updates = await head.section()
        # git reads what a push can do from every update, not only the first.
        able = b"".join(update.partition(b"\0")[2] for update in updates)
        if b"push-options" not in able or not any(map(MERGE_REQUEST.match, await head.section())):
            return None
    except ValueError:
        return Response(status_code=400)
    if b"report-status" not in able or b"side-band-64k" not in able:
        return PlainTextResponse(NO_MERGE_REQUEST + b"\n", 403)
    report = pkt(b"unpack ok\n") + b"".join(
        pkt(b"ng %b %b\n" % (update[1], NO_MERGE_REQUEST)) for update in map(UPDATE.match, updates) if update
    ) + b"0000"
    banded = b"".join(pkt(b"\x01" + report[at:at + 60_000]) for at in range(0, len(report), 60_000))
    return Response(banded + b"0000", media_type="application/x-git-receive-pack-result")


def own_account(scope: RunScope, provider: str = "github") -> Grant | None:
    """The person's own GitHub or GitLab sign-in, where the chat has it.

    git and gh then act as that person, as in their own terminal. That is for a chat the person is in and for a run
    of their own automation. With either credential the host decides what a push or a request may do: nothing here
    adds a branch rule or refuses a review or a merge. Only a workspace connection is held to its own setting for
    merge requests (`refusal`).
    """
    return next((
        grant for grant in scope.grants
        if grant.kind == provider and grant.policy.get("oauth") and scope.authority.surface in ("web", "automation")
    ), None)


def host(connections: ProductConnections, scope: RunScope, provider: str) -> str:
    """Where the chat's git finds a provider: GitHub, or the GitLab the person signed in to, or else the one of the
    workspace connection as it names it now."""
    if provider == "github":
        return GITHUB
    if own_account(scope, provider) is not None:
        return connections.settings.gitlab_oauth_base_url
    return next((
        str(grant.policy["product"]["base_url"]) for grant in scope.grants
        if grant.kind == "gitlab" and grant.policy.get("product")
    ), "")


def reason(error: Exception) -> str:
    """Why the turn may not use a connection, in the words the built-in agent is given for it."""
    return str(getattr(error, "detail", error))


async def access(
    connections: ProductConnections, scope: RunScope, provider: str, origin: str, repository: str, *, writing: bool,
) -> tuple[str, dict[str, str], Grant | None]:
    """The repository's name on its host, and the credential for it: the person's own sign-in, or else the one
    workspace connection selected for the chat that allows this, which is then named too."""
    account, user = own_account(scope, provider), "x-access-token" if provider == "github" else "oauth2"
    if account is not None:
        token = (await connections.credentials(scope, account, write=writing))["access_token"]
        return repository, {"Authorization": "Basic " + base64.b64encode(f"{user}:{token}".encode()).decode()}, None
    connector = getattr(connections.connectors, provider)
    try:
        target = await source_database(connector.target, repository)
    except ConnectorError:
        return repository, {}, None
    selected = [
        grant for grant in scope.grants
        if grant.kind == provider and (grant.policy.get("product") or {}).get("repository_id") == target
        and permits(grant, "publish_branch" if writing else "checkout", writing=writing)
    ]
    if len(selected) != 1:
        return repository, {}, None
    token = (await connections.credentials(scope, selected[0], write=writing))["access_token"]
    if provider == "github":
        # The token is for that repository alone; its current name also serves one it was renamed from.
        name = await source_database(connector.repository_name, target)
    else:
        # The token reaches every project of the connection, so GitLab confirms this path is still that project.
        info = await connections.execution.call(
            lambda bound: bound.gitlab.request("GET", f"/projects/{target}", token=token, base_url=origin),
        )
        name, _ = metadata(info, origin=origin, target=target, requested_url=f"{origin}/{repository}")
    return name, {"Authorization": "Basic " + base64.b64encode(f"{user}:{token}".encode()).decode()}, selected[0]


async def pull_request_token(connections: ProductConnections, scope: RunScope, *, writing: bool) -> str:
    """An App token for code and pull requests in the chat's GitHub repositories, as git's own token is.

    Writing covers only the repositories whose connection lets the chat open a pull request, and changes code,
    which a merge does, only where every one of them also lets it push.
    """
    grants = [
        grant for grant in scope.grants if grant.kind == "github" and grant.policy.get("product")
        and permits(grant, "open_pull_request" if writing else "pull_request_read", writing=writing)
    ]
    if not grants:
        return ""
    await connections.check(scope, grants[0], write=writing)

    minted = await connections.execution.call(lambda bound: bound.github.request(
        "POST", f"/app/installations/{int(bound.github.saved_credentials()['installation_id'])}/access_tokens",
        token=bound.github.app_jwt(), json={
            "repository_ids": [grant.policy["product"]["repository_id"] for grant in grants],
            "permissions": {
                "contents": "write" if writing and all(permits(grant, "publish_branch", writing=True) for grant in grants) else "read",
                "pull_requests": "write" if writing else "read",
            },
        },
    ))
    await connections.check(scope, grants[0])
    return minted["token"]


def product_git_routes(runtime: Runtime) -> APIRouter:
    router = APIRouter()
    service, connections = runtime.product_inference, runtime.product_connections

    async def live(scope: RunScope) -> RunScope:
        """The turn's scope with the grants as they are now, which a stopped turn or changed connection has not."""
        scope = await _authorize_broker_scope(service, scope)
        return replace(scope, grants=await service.database.authorize_scope(scope))

    @router.api_route("/broker/native/git/{provider}/{path:path}", methods=["GET", "POST"], include_in_schema=False)
    async def git(request: Request, provider: str, path: str) -> Response:
        call = next((call for call in CALLS if path.endswith("/" + call)), "")
        turn = _turn(service, request.headers.get("authorization", ""))
        if provider not in PROVIDERS or turn is None or not call or (request.method == "GET") != (call == "info/refs"):
            return Response(status_code=403)
        asked = {name: value for name, value in request.query_params.items() if name == "service"}
        writing = "git-receive-pack" in (call, asked.get("service"))
        try:
            scope = await live(turn[0])
            # Read from the grants as they are now, not as they were when the key was made.
            origin = host(connections, scope, provider)
            try:
                # The repository address as the built-in agent reads one: a host's own path and nothing that steers it.
                repository = urlsplit(canonical_repository_url(f"{origin}/{path.removesuffix('/' + call)}")).path[1:]
            except ValueError:
                return Response(status_code=403)
            repository, credential, shared = await access(connections, scope, provider, origin, repository, writing=writing)
        except (PermissionError, HTTPException) as error:
            return PlainTextResponse(reason(error) + "\n", 403)
        except (ConnectorError, LookupError, ValueError, TypeError):
            return PlainTextResponse("The connection for that repository could not be used.\n", 502)
        headers = {name: request.headers[name] for name in SENT_ON if name in request.headers}
        content = request.stream() if request.method == "POST" else None
        if content and shared and (provider, call) == ("gitlab", "git-receive-pack") and not permits(
            shared, "open_merge_request", writing=True,
        ):
            head = Head(content)
            if (refused := await refusal(head)) is not None:
                return refused
            # The host is told of no encoding to undo, so it reads the push as it was read here.
            headers.pop("content-encoding", None)
            content = head.whole()
        client = httpx.AsyncClient(timeout=TIMEOUT, transport=GitLabTransport(
            allow_loopback_http=connections.connectors.gitlab.allow_loopback_http,
        ) if provider == "gitlab" else None)
        try:
            upstream = await client.send(client.build_request(
                request.method, f"{origin}/{repository}.git/{call}", params=asked,
                content=content,
                headers={**headers, **credential, "Accept-Encoding": "identity"},
            ), stream=True)
        except BaseException as error:
            await client.aclose()
            if isinstance(error, httpx.HTTPError | ConnectorError):
                return Response(status_code=502)
            raise
        if upstream.status_code == 401:
            # The host asks for a sign-in: it turned down the one that was sent, or no connection selected for this
            # chat allows this on that repository.
            await client.aclose()
            return PlainTextResponse(TURNED_DOWN.format(PROVIDERS[provider]) + "\n" if credential else (
                f"No {PROVIDERS[provider]} connection selected for this chat allows "
                f"{'pushing to' if writing else 'reading'} {repository}.\n"
            ), 403)

        async def answer() -> AsyncIterator[bytes]:
            try:
                async for chunk in upstream.aiter_raw():
                    yield chunk
            finally:
                await upstream.aclose()
                await client.aclose()

        return StreamingResponse(answer(), status_code=upstream.status_code, headers={
            "content-type": upstream.headers.get("content-type", "application/octet-stream"),
        })

    @router.api_route(
        "/broker/native/github/{path:path}", methods=["GET", "POST", "PATCH", "PUT", "DELETE"], include_in_schema=False,
    )
    async def github(request: Request, path: str) -> Response:
        """GitHub's API for gh, with the person's own sign-in, or else an App token for the chat's repositories."""
        turn, body, asked = _turn(service, request.headers.get("authorization", "")), await request.body(), ""
        if turn is None or not API_PATH.fullmatch(path) or any(not part.strip(".") for part in path.split("/")):
            return Response(status_code=403)
        graphql = path.lower() == "graphql"
        if graphql:
            try:
                document = json.loads(body)
                asked, body = document["query"], json.dumps(document).encode()
                if not isinstance(asked, str):
                    raise TypeError("Not a GraphQL document.")
            except (ValueError, KeyError, TypeError, RecursionError):
                return Response(status_code=400)
        writing = "mutation" in asked if graphql else request.method != "GET"
        try:
            scope = await live(turn[0])
            account = own_account(scope)
            token = (
                (await connections.credentials(scope, account, write=writing))["access_token"] if account is not None
                else await pull_request_token(connections, scope, writing=writing)
            )
        except (PermissionError, HTTPException) as error:
            return JSONResponse({"message": reason(error)}, 403)
        except (ConnectorError, LookupError, ValueError, TypeError):
            return JSONResponse({"message": "The GitHub connection could not be used."}, 502)
        if not token:
            return JSONResponse({"message": "No GitHub connection selected for this chat allows that."}, 403)
        headers = {name: request.headers[name] for name in API_SENT_ON if name in request.headers}
        try:
            async with httpx.AsyncClient(timeout=TIMEOUT) as client:
                # GraphQL goes on as the document that was checked: JSON, with nothing beside it in the address.
                answer = await client.request(
                    request.method, f"{connections.connectors.github.api_url}/{path}",
                    params=None if graphql else request.url.query, content=body,
                    headers={**headers, **({"content-type": "application/json"} if graphql else {}), "Authorization": "Bearer " + token},
                )
        except httpx.HTTPError:
            return JSONResponse({"message": "GitHub did not answer."}, 502)
        if answer.status_code == 401:
            return JSONResponse({"message": TURNED_DOWN.format("GitHub")}, 403)
        return Response(answer.content, answer.status_code, headers={
            name: answer.headers[name] for name in ("content-type", "link") if name in answer.headers
        })

    return router
