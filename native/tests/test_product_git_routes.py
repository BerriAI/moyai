"""Real git and gh, set up as the runner sets them up, through the runner and the broker to a stand-in host.

The host runs `git http-backend` over repositories on disk, asks for a sign-in on the private ones, and answers
the few API calls GitHub and GitLab are asked here.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import shutil
import socket
import subprocess
import tempfile
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
import uvicorn
from app.db import Store
from app.security import Security as SourceSecurity
from cryptography.fernet import Fernet
from fastapi import FastAPI
from test_harness_turn import runner
from test_product_identity import settings_for

from moyai import product_git_routes
from moyai.contracts import Grant, RunScope
from moyai.product_connections import ProductConnections
from moyai.product_inference_routes import turn_key

PRIVATE = {"org/repo", "org/secret", "group/subgroup/project-7"}
MINE = "this chat pushes only to branches named moyai/session/..."
OPTIONS = "this chat's pushes take only the merge_request.create, .draft, .target and .title options"
# What GitHub's GraphQL answers here, whatever was asked: the repository, with no pull request yet, and a new one.
GRAPHQL = {"data": {
    "repository": {
        "id": "R_1", "name": "repo", "owner": {"login": "org"}, "defaultBranchRef": {"name": "main"},
        "viewerPermission": "WRITE",
        "pullRequests": {"totalCount": 0, "nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": ""}},
    },
    "createPullRequest": {"pullRequest": {"id": "PR_7", "url": "https://github.com/org/repo/pull/7"}},
}}
QUIET = {
    "PATH": os.environ["PATH"], "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_SYSTEM": "/dev/null",
    "GIT_TERMINAL_PROMPT": "0",
}


class Host:
    """GitHub or GitLab: serves the repositories under `root` and records what each request carried."""

    def __init__(self, root: Path) -> None:
        self.root, self.address, self.seen = root, "", list[tuple[str, str, str]]()
        # What its API was asked: the call, the credential it came with, and what was sent.
        self.asked, self.minted, self.encodings = list[tuple[str, str, Any]](), list[Any](), set[str]()
        # The last body its API was sent, as it arrived, and something to do while a token is being made.
        self.raw, self.minting = b"", lambda: None
        # The headers of every request, in order.
        self.sent = list[dict[str, str]]()
        # GitLab's own word on which project has the id the connection selected.
        self.project = "group/subgroup/project-7"

    def create(self, name: str) -> Path:
        path = self.root / (name + ".git")
        work = self.root / "work" / name
        work.mkdir(parents=True)
        author = ["-c", "user.name=Host", "-c", "user.email=host@example.test"]
        (work / "README.md").write_text(name + "\n")
        for command in (
            ["init", "-q", "-b", "main"], [*author, "commit", "-q", "--allow-empty", "-m", "First"], ["add", "."],
            [*author, "commit", "-q", "-m", "Second"], ["clone", "-q", "--bare", ".", str(path)],
        ):
            subprocess.run(["git", *command], cwd=work, check=True, env=QUIET)
        # As GitLab does, it takes push options; `options` holds the ones the last push arrived with.
        subprocess.run(["git", "config", "receive.advertisePushOptions", "true"], cwd=path, check=True, env=QUIET)
        (path / "hooks" / "pre-receive").write_text(
            "#!/bin/sh\ncat > /dev/null\nenv | grep '^GIT_PUSH_OPTION_[0-9]' | sort > options\nexit 0\n",
        )
        (path / "hooks" / "pre-receive").chmod(0o755)
        return path

    async def git(self, repository: str, *command: str) -> str:
        """What the host itself holds for a repository."""
        return await asyncio.to_thread(
            subprocess.check_output, ["git", *command], cwd=self.root / (repository + ".git"), env=QUIET, text=True,
        )

    def credential(self, request: int = -1) -> str:
        return base64.b64decode(self.seen[request][2].removeprefix("Basic ")).decode()

    def api(self, call: str, credential: str, body: bytes) -> Any:
        """What GitHub's or GitLab's API answers; nothing for a git request."""
        path = call.split()[1]
        if not path.startswith(("/app/", "/api/v4/", "/graphql", "/GraphQL", "/repos/")):
            return None
        sent = json.loads(body) if body else None
        if path.endswith("/access_tokens"):
            # GitHub's token service: the token says what it was made for.
            self.minted.append(sent)
            self.minting()
            allowed, repositories = sent["permissions"], "-".join(map(str, sent["repository_ids"]))
            return {"token": f"{allowed['contents']}-code-{allowed['pull_requests']}-pulls-{repositories}",
                    "expires_at": "2099-01-01T00:00:00Z"}
        if path.startswith("/api/v4/projects/"):
            return {"id": 7, "path_with_namespace": self.project, "web_url": f"{self.address}/{self.project}"}
        self.asked.append((call, credential, sent))
        self.raw = body
        return {"html_url": "https://github.com/org/repo/pull/7"} if path.startswith("/repos/") else GRAPHQL

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        body = b""
        while True:
            message = await receive()
            body += message.get("body", b"")
            if not message.get("more_body"):
                break
        headers = {name.decode(): value.decode() for name, value in scope["headers"]}
        self.sent.append(headers)
        query = scope["query_string"].decode()
        call = scope["method"] + " " + scope["path"] + ("?" + query if query else "")
        answer = self.api(call, headers.get("authorization", ""), body)
        if answer is not None:
            await send({"type": "http.response.start", "status": 200, "headers": [
                (b"content-type", b"application/json"), (b"link", b'<https://api.github.com/next>; rel="next"'),
                (b"x-oauth-scopes", b"repo"),
            ]})
            await send({"type": "http.response.body", "body": json.dumps(answer).encode()})
            return
        self.seen.append((scope["method"], call.split()[1], headers.get("authorization", "")))
        self.encodings.add(headers.get("accept-encoding", ""))
        if scope["path"].split(".git/")[0].strip("/") in PRIVATE and "authorization" not in headers:
            await send({"type": "http.response.start", "status": 401, "headers": [(b"www-authenticate", b"Basic")]})
            await send({"type": "http.response.body", "body": b""})
            return
        process = await asyncio.create_subprocess_exec(
            "git", "http-backend", stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, env={
                **QUIET, "GIT_PROJECT_ROOT": str(self.root), "GIT_HTTP_EXPORT_ALL": "1", "REMOTE_USER": "host",
                "REQUEST_METHOD": scope["method"], "PATH_INFO": scope["path"], "QUERY_STRING": query,
                "CONTENT_TYPE": headers.get("content-type", ""), "CONTENT_LENGTH": str(len(body)),
                "GIT_PROTOCOL": headers.get("git-protocol", ""),
            },
        )
        answer, _ = await process.communicate(body)
        head, _, content = answer.partition(b"\r\n\r\n")
        fields = dict(line.split(": ", 1) for line in head.decode().split("\r\n"))
        await send({
            "type": "http.response.start", "status": int(fields.pop("Status", "200").split()[0]),
            "headers": [(name.lower().encode(), value.encode()) for name, value in fields.items()],
        })
        await send({"type": "http.response.body", "body": content})


@asynccontextmanager
async def served(app: Any, also: Path | None = None) -> AsyncIterator[str]:
    """Serve on a loopback port, and on the socket at `also` as the runner does for gh."""
    listeners = [socket.socket()]
    listeners[0].bind(("127.0.0.1", 0))
    if also is not None:
        listeners.append(socket.socket(socket.AF_UNIX))
        listeners[1].bind(str(also))
    server = uvicorn.Server(uvicorn.Config(
        # The computer's uvicorn has only this reader, which hands a proxy's request on with its whole address.
        app, log_level="critical", lifespan="off", timeout_graceful_shutdown=1, http="h11" if also else "auto",
    ))
    serving = asyncio.create_task(server.serve(sockets=listeners))
    try:
        yield f"http://127.0.0.1:{listeners[0].getsockname()[1]}"
    finally:
        server.should_exit = True
        await serving


class Computer:
    """The chat's computer: git and gh with the settings the runner made for the turn, and nothing else of Moyai's."""

    def __init__(self, home: Path) -> None:
        self.home = home
        self.environment = {
            **QUIET, "HOME": str(home), "GIT_CONFIG_GLOBAL": str(home / "gitconfig"), "NO_COLOR": "1",
            "GIT_CONFIG_SYSTEM": os.environ["GIT_CONFIG_SYSTEM"], "GH_CONFIG_DIR": os.environ["GH_CONFIG_DIR"],
        }

    async def run(self, *command: str, cwd: str = "") -> subprocess.CompletedProcess[str]:
        return await asyncio.to_thread(
            subprocess.run, command, cwd=self.home / cwd, env=self.environment, capture_output=True, text=True, timeout=60,
        )

    async def git(self, *command: str, cwd: str = "") -> subprocess.CompletedProcess[str]:
        return await self.run("git", "-c", "user.name=CLI", "-c", "user.email=cli@example.test", *command, cwd=cwd)

    async def commit(self, repository: str, text: str) -> None:
        (self.home / repository / "change.txt").write_text(text)
        assert not (await self.git("add", ".", cwd=repository)).returncode
        assert not (await self.git("commit", "-q", "-m", text, cwd=repository)).returncode

    def holds(self, *secrets: str) -> bool:
        kept = b"".join(path.read_bytes() for path in self.home.rglob("*") if path.is_file())
        return any(secret.encode() in kept or base64.b64encode(secret.encode()) in kept for secret in secrets)


@pytest.fixture
async def rig(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> AsyncIterator[SimpleNamespace]:
    """A running CLI turn of a chat that has the workspace's GitHub and GitLab connections."""
    host = Host(tmp_path / "host")
    for name in ("org/repo", "org/public", "org/secret", "group/subgroup/project-7"):
        host.create(name)
    settings = settings_for(tmp_path, gitlab_allow_loopback_http=True)
    store = Store(settings.data_dir, settings.agent_model)
    with store.connect() as db:
        db.execute(
            "INSERT INTO users(id,kind,email,name,created_at,updated_at) VALUES(?,?,?,?,?,?)",
            ("google:owner", "google", "owner@example.test", "Owner", "2026-12-09", "2026-12-09"),
        )
    # `live` holds what the chat has beyond its repository connections.
    turn = SimpleNamespace(over=False, live=dict[str, Grant]())

    async def authorize(scope: RunScope) -> list[Any]:
        if turn.over:
            raise PermissionError("This execution has been stopped or superseded.")
        live = {grant.id: grant for grant in await connections.resolve_grants(scope.actor_id, ["github", "gitlab"])}
        current = [(live | turn.live)[grant.id] for grant in scope.grants if grant.id in live | turn.live]
        if [(grant.id, grant.revision) for grant in current] != [(grant.id, grant.revision) for grant in scope.grants]:
            raise PermissionError("Connection access changed. Start a fresh authorized turn.")
        return current

    connections = ProductConnections(
        SimpleNamespace(store_proxy=store, security=SourceSecurity(settings), settings=settings),
        SimpleNamespace(authorize_scope=authorize),
    )
    installation = {"kind": "github_app", "installation_id": 1, "account_id": 1, "repository_ids": [1]}
    connections.connectors.save("github", installation, "Selected repositories")
    connections.connectors.github.save_app({"id": 1})
    connections.connectors.github.remember_repository({"id": 1, "full_name": "org/repo", "owner": {"id": 1}}, installation)
    # The App's signing key is not here; the stand-in token service takes any.
    monkeypatch.setattr(connections.connectors.github, "app_jwt", lambda config=None: "app-jwt")
    service = SimpleNamespace(database=SimpleNamespace(
        security=product_git_routes_security(), settings=SimpleNamespace(computer_lifetime=60), authorize_scope=authorize,
    ))
    app, named, uncompressed = FastAPI(), set[str](), set[str]()
    app.include_router(product_git_routes.product_git_routes(
        SimpleNamespace(product_inference=service, product_connections=connections),
    ))

    @app.middleware("http")
    async def name(request: Any, call_next: Any) -> Any:
        named.add(request.headers["host"])
        uncompressed.add(request.headers.get("accept-encoding", ""))
        answer = await call_next(request)
        answer.headers["x-broker"] = "1"
        return answer

    # A socket's address must be short, so the runner's own folder is not under pytest's.
    state = Path(tempfile.mkdtemp(prefix="moyai-", dir="/tmp"))
    monkeypatch.setattr(runner, "STATE", state / "cli-session")
    for name in ("GIT_CONFIG_SYSTEM", "GH_CONFIG_DIR"):
        monkeypatch.setenv(name, "")
    (tmp_path / "computer").mkdir()
    try:
        async with served(host) as address, served(app) as broker:
            host.address = address
            monkeypatch.setattr(product_git_routes, "GITHUB", address)
            monkeypatch.setattr(connections.connectors.github, "api_url", address)
            connections.connectors.save("gitlab", {
                "access_token": "gitlab-token", "kind": "personal", "base_url": address, "repository_ids": [7],
                "repositories": [{"id": 7, "full_name": "group/subgroup/project-7"}],
            }, "gitlab")
            grants = await connections.resolve_grants("google:owner", ["github", "gitlab"])
            scope = RunScope("session", "turn", "google:owner", "test", grants)
            # What the worker sends the runner for the turn.
            request = {"gateway": broker + "/broker/native", "git": {"https://github.com": "github", address: "gitlab"}}

            def start_turn(**changes: Any) -> None:
                request["key"] = turn_key(service, replace(scope, **changes), "cli/1", "cli")

            start_turn()
            async with served(runner.Repositories(request, runner.McpRelay()), state / "gh.sock") as forwarder:
                runner.repository_settings(request, forwarder)
                yield SimpleNamespace(
                    host=host, gitlab=address, computer=Computer(tmp_path / "computer"), turn=turn, request=request,
                    start_turn=start_turn, connections=connections, store=store, grants=grants, state=state,
                    runner=forwarder, named=named, uncompressed=uncompressed,
                    broker=lambda: httpx.AsyncClient(
                        base_url=request["gateway"], headers={"authorization": "Bearer " + request["key"]},
                    ),
                )
    finally:
        store.close()
        shutil.rmtree(state)


def product_git_routes_security() -> Any:
    from moyai.security import Security

    return Security(Fernet.generate_key())


async def test_cli_clones_and_pushes_a_selected_github_repository_and_holds_no_credential(rig: SimpleNamespace) -> None:
    computer, host = rig.computer, rig.host
    cloned = await computer.git("clone", "-q", "https://github.com/org/repo")
    assert not cloned.returncode, cloned.stderr
    assert (computer.home / "repo" / "README.md").read_text() == "org/repo\n"
    # The host got the connection's read token for that repository, added by the broker, and no other question.
    assert {method + " " + path for method, path, _ in host.seen} == {
        "GET /org/repo.git/info/refs?service=git-upload-pack", "POST /org/repo.git/git-upload-pack",
    }
    assert host.credential() == "x-access-token:read-code-read-pulls-1" and host.encodings == {"identity"}

    await computer.commit("repo", "A fix")
    pushed = await computer.git("push", "-q", "origin", "HEAD:refs/heads/moyai/session/a-fix", cwd="repo")
    assert not pushed.returncode, pushed.stderr
    assert host.credential() == "x-access-token:write-code-write-pulls-1"
    assert await host.git("org/repo", "log", "-1", "--format=%s", "moyai/session/a-fix") == "A fix\n"

    # The checkout names GitHub, which is how gh knows it, and neither a token nor the turn's key is in the computer
    # or in the settings the runner wrote.
    assert (await computer.git("remote", "get-url", "origin", cwd="repo")).stdout == "http://github.com/org/repo\n"
    assert "https://github.com/org/repo" in (computer.home / "repo" / ".git" / "config").read_text()
    assert not computer.holds("code-read-pulls-1", "x-access-token:read-code-read-pulls-1", rig.request["key"])
    written = b"".join(path.read_bytes() for path in rig.state.rglob("*") if path.is_file())
    assert rig.request["key"].encode() not in written and b"pulls-1" not in written
    # The runner asks the broker under the broker's own name, as whatever stands in front of the broker expects,
    # and for answers it can pass on as they are.
    assert rig.named == {rig.request["gateway"].removeprefix("http://").removesuffix("/broker/native")}
    assert rig.uncompressed == {"identity"}
    # git's own protocol version reaches the host; the turn's key never does.
    assert "version=2" in {sent.get("git-protocol") for sent in host.sent}
    assert not any(rig.request["key"] in value for sent in host.sent for value in sent.values())


async def test_large_push_from_a_shallow_clone_reaches_the_host_whole(rig: SimpleNamespace) -> None:
    computer, host = rig.computer, rig.host
    assert not (await computer.git("clone", "-q", "--depth", "1", "https://github.com/org/repo")).returncode
    assert (computer.home / "repo" / ".git" / "shallow").exists()
    # More than git sends in one piece: it first asks with an empty push, then streams this one.
    (computer.home / "repo" / "large.bin").write_bytes(os.urandom(3 * 1024 * 1024))
    await computer.commit("repo", "A large file")
    pushed = await computer.git("push", "-q", "origin", "HEAD:refs/heads/moyai/session/large", cwd="repo")
    assert not pushed.returncode, pushed.stderr
    assert await host.git("org/repo", "cat-file", "-s", "moyai/session/large:large.bin") == f"{3 * 1024 * 1024}\n"
    assert [method + " " + path for method, path, _ in host.seen].count("POST /org/repo.git/git-receive-pack") == 2


def update(ref: str, able: str = "") -> bytes:
    return product_git_routes.pkt(f"{'0' * 40} {'1' * 40} {ref}{able}\n".encode())


async def test_push_that_cannot_show_a_refusal_per_ref_is_refused_whole(rig: SimpleNamespace) -> None:
    shown = "\0report-status side-band-64k"
    async with rig.broker() as cli:
        plain = await cli.post("/git/github/org/repo.git/git-receive-pack", content=update("refs/heads/main") + b"0000")
        # More refusals than one message to git holds.
        many = b"".join(update(f"refs/heads/branch-{number}", shown) for number in range(1000)) + b"0000"
        long = await cli.post("/git/github/org/repo.git/git-receive-pack", content=many)
        one = await cli.post("/git/github/org/repo.git/git-receive-pack", content=update("refs/heads/main", shown) + b"0000")
        # Names that only look like one of this chat's branches.
        for ref in ("moyai/session/a-fix", "refs/heads/moyai/session/../../main", "refs/heads/moyai/session/a.lock"):
            odd = await cli.post("/git/github/org/repo.git/git-receive-pack", content=update(ref) + b"0000")
            assert (odd.status_code, odd.text) == (403, MINE + "\n")
        # The host takes "this push sends options" from any update, so an option after a later one is read too.
        late = update("refs/heads/moyai/session/a") + update("refs/heads/moyai/session/b", "\0push-options") + b"0000"
        hidden = await cli.post(
            "/git/github/org/repo.git/git-receive-pack", content=late + product_git_routes.pkt(b"ci.skip") + b"0000",
        )
    assert (plain.status_code, plain.text) == (403, MINE + "\n") and (long.status_code, long.text) == (403, MINE + "\n")
    assert one.status_code == 200 and b"ng refs/heads/main " + MINE.encode() in one.content
    assert (hidden.status_code, hidden.text) == (403, OPTIONS + "\n")
    assert not rig.host.seen


async def test_push_outside_this_chats_branches_is_refused_in_words_git_shows(rig: SimpleNamespace) -> None:
    computer, host = rig.computer, rig.host
    await host.git("org/repo", "branch", "moyai/other/work", "main")
    assert not (await computer.git("clone", "-q", "https://github.com/org/repo")).returncode
    await computer.commit("repo", "Straight to main")
    before = len(host.seen)
    for refs in (
        ["HEAD:main"], ["HEAD:refs/heads/moyai/session/ok", "HEAD:refs/tags/v1"], [":main"], ["--force", "HEAD:main"],
        # Another chat's branch, which the built-in agent would not move either.
        ["--force", "HEAD:moyai/other/work"], [":moyai/other/work"], ["HEAD:refs/heads/moyai/session"],
    ):
        pushed = await computer.git("push", "origin", *refs, cwd="repo")
        assert pushed.returncode and MINE in pushed.stderr, pushed.stderr
        assert "[remote rejected]" in pushed.stderr
    # git asked the host what it has each time; no push reached it.
    assert all(method == "GET" for method, _, _ in host.seen[before:])
    # More than git sends in one piece: the refusal arrives while git is still sending, and git still shows it.
    (computer.home / "repo" / "large.bin").write_bytes(os.urandom(3 * 1024 * 1024))
    await computer.commit("repo", "A large file, straight to main")
    large = await computer.git("push", "origin", "HEAD:main", cwd="repo")
    assert large.returncode and "[remote rejected]" in large.stderr and MINE in large.stderr, large.stderr
    assert await host.git("org/repo", "for-each-ref", "--format=%(refname) %(subject)") == (
        "refs/heads/main Second\nrefs/heads/moyai/other/work Second\n"
    )


async def test_push_asks_gitlab_for_a_merge_request_and_for_nothing_that_merges_or_skips_its_checks(
    rig: SimpleNamespace,
) -> None:
    computer, host = rig.computer, rig.host
    assert not (await computer.git("clone", "-q", rig.gitlab + "/group/subgroup/project-7.git", "project")).returncode
    await computer.commit("project", "A fix")
    opened = await computer.git(
        "push", "-q", "origin", "HEAD:refs/heads/moyai/session/a-fix", "-o", "merge_request.create",
        "-o", "merge_request.target=main", "-o", "merge_request.title=A fix", "-o", "merge_request.draft", cwd="project",
    )
    assert not opened.returncode, opened.stderr
    received = host.root / "group/subgroup/project-7.git" / "options"
    assert received.read_text().splitlines() == [
        "GIT_PUSH_OPTION_0=merge_request.create", "GIT_PUSH_OPTION_1=merge_request.target=main",
        "GIT_PUSH_OPTION_2=merge_request.title=A fix", "GIT_PUSH_OPTION_3=merge_request.draft",
    ]
    received.unlink()
    await computer.commit("project", "More")
    for option in (
        "merge_request.merge_when_pipeline_succeeds", "merge_request.description=/merge", "ci.skip",
        "secret_push_protection.skip_all", "ci.variable=DEPLOY=1",
    ):
        refused = await computer.git(
            "push", "origin", "HEAD:refs/heads/moyai/session/a-fix", "-o", "merge_request.create", "-o", option,
            cwd="project",
        )
        assert refused.returncode and OPTIONS in refused.stderr, refused.stderr
    assert not received.exists()
    assert await host.git("group/subgroup/project-7", "log", "-1", "--format=%s", "moyai/session/a-fix") == "A fix\n"


async def test_repository_no_selected_connection_covers_goes_on_without_a_credential(rig: SimpleNamespace) -> None:
    computer, host = rig.computer, rig.host
    assert not (await computer.git("clone", "-q", "https://github.com/org/public")).returncode
    assert (computer.home / "public" / "README.md").read_text() == "org/public\n"
    assert {credential for _, _, credential in host.seen} == {""}

    refused = await computer.git("clone", "-q", "https://github.com/org/secret")
    assert refused.returncode and "No GitHub connection selected for this chat allows reading org/secret." in refused.stderr
    assert not (computer.home / "secret").exists()

    # Two connections for one repository do not say which one the chat means.
    copy = replace(next(grant for grant in rig.grants if grant.kind == "github"), id="copy")
    rig.turn.live["copy"] = copy
    rig.start_turn(grants=[*rig.grants, copy])
    twice = await computer.git("clone", "-q", "https://github.com/org/repo")
    assert twice.returncode and "No GitHub connection selected for this chat allows reading org/repo." in twice.stderr
    assert {credential for _, _, credential in host.seen} == {""}


async def test_repository_is_reached_under_its_current_name_by_a_name_it_had(rig: SimpleNamespace) -> None:
    computer, host = rig.computer, rig.host
    github = rig.connections.connectors.github
    github.remember_repository({"id": 1, "full_name": "org/repo", "owner": {"id": 1}}, github.saved_credentials(), "org/was")
    assert not (await computer.git("clone", "-q", "https://github.com/Org/Was")).returncode
    assert {path.split(".git/")[0] for _, path, _ in host.seen} == {"/org/repo"}
    assert host.credential() == "x-access-token:read-code-read-pulls-1"


async def test_chat_with_a_connection_that_holds_a_credential_reaches_its_repositories(rig: SimpleNamespace) -> None:
    # The turn's key names the chat's connections without their credentials; the route uses them as they are now.
    gateway = Grant("gateway", "litellm", 1, "sealed-credential", False, {})
    rig.turn.live["gateway"] = gateway
    rig.start_turn(grants=[*rig.grants, gateway])
    cloned = await rig.computer.git("clone", "-q", "https://github.com/org/repo")
    assert not cloned.returncode, cloned.stderr
    assert rig.host.credential() == "x-access-token:read-code-read-pulls-1"


async def test_read_only_connection_clones_and_does_not_push(rig: SimpleNamespace) -> None:
    computer, host = rig.computer, rig.host
    rig.store.execute("INSERT INTO connection_policies(provider,enabled,read_only) VALUES('github',1,1)")
    # The policy change made new grants; this turn started after it.
    grants = await rig.connections.resolve_grants("google:owner", ["github", "gitlab"])
    assert [grant.read_only for grant in grants if grant.kind == "github"] == [True]
    rig.start_turn(grants=grants)
    assert not (await computer.git("clone", "-q", "https://github.com/org/repo")).returncode
    await computer.commit("repo", "A fix")
    pushed = await computer.git("push", "origin", "HEAD:refs/heads/moyai/session/a-fix", cwd="repo")
    assert pushed.returncode and "No GitHub connection selected for this chat allows pushing to org/repo." in pushed.stderr
    assert all("write-code" not in base64.b64decode(credential[6:]).decode() for _, _, credential in host.seen)

    # gh reads its pull requests and changes none.
    async with rig.broker() as cli:
        read = await cli.get("/github/repos/org/repo/pulls")
        written = await cli.post("/github/repos/org/repo/pulls", json={"title": "A fix"})
    assert read.status_code == 200 and host.asked == [("GET /repos/org/repo/pulls", "Bearer read-code-read-pulls-1", None)]
    assert (written.status_code, written.json()) == (
        403, {"message": "No GitHub connection selected for this chat allows that."},
    )


async def test_gitlab_project_is_cloned_and_pushed_with_the_gitlab_connections_token(
    rig: SimpleNamespace, monkeypatch: pytest.MonkeyPatch,
) -> None:
    computer, host, guarded, transport = rig.computer, rig.host, list[Any](), product_git_routes.GitLabTransport
    # GitLab's address is the connection's own, so its requests go through the transport that vets where they land.
    monkeypatch.setattr(product_git_routes, "GitLabTransport", lambda **options: guarded.append(options) or transport(**options))
    assert not (await computer.git("ls-remote", "https://github.com/org/repo")).returncode and not guarded
    cloned = await computer.git("clone", "-q", rig.gitlab + "/group/subgroup/project-7.git", "project")
    assert not cloned.returncode, cloned.stderr
    assert (computer.home / "project" / "README.md").read_text() == "group/subgroup/project-7\n"
    await computer.commit("project", "A fix")
    assert not (await computer.git("push", "-q", "origin", "HEAD:refs/heads/moyai/session/a-fix", cwd="project")).returncode
    gitlab = [(path, credential) for _, path, credential in host.seen if not path.startswith("/org/repo.git/")]
    assert {base64.b64decode(credential.removeprefix("Basic ")) for _, credential in gitlab} == {b"oauth2:gitlab-token"}
    assert all(path.startswith("/group/subgroup/project-7.git/") for path, _ in gitlab)
    assert guarded and all(options == {"allow_loopback_http": True} for options in guarded)


async def test_gitlab_token_is_not_sent_to_a_path_gitlab_says_is_no_longer_the_selected_project(
    rig: SimpleNamespace,
) -> None:
    # The selected project was renamed, and its old path may now be another project the token also reaches.
    rig.host.project = "group/renamed"
    refused = await rig.computer.git("clone", "-q", rig.gitlab + "/group/subgroup/project-7.git", "project")
    assert refused.returncode and "The connection for that repository could not be used." in refused.stderr
    assert not rig.host.seen


async def test_key_of_a_turn_that_is_over_or_changed_reaches_no_host(rig: SimpleNamespace) -> None:
    computer, host = rig.computer, rig.host
    rig.turn.over = True
    for repository in ("org/repo", "org/public"):
        stopped = await computer.git("clone", "-q", "https://github.com/" + repository)
        assert stopped.returncode and "This chat's turn is over, or its connections changed." in stopped.stderr
    async with rig.broker() as cli:
        over = await cli.get("/github/repos/org/repo/pulls")
    assert (over.status_code, over.json()) == (403, {"message": "This chat's turn is over, or its connections changed."})
    rig.turn.over = False
    rig.request["key"] += "x"
    assert (await computer.git("clone", "-q", "https://github.com/org/public")).returncode
    async with rig.broker() as cli:
        assert (await cli.get("/github/repos/org/repo/pulls")).status_code == 403
        assert (await cli.get("/git/github/org/public.git/info/refs?service=git-upload-pack")).status_code == 403
    assert not host.seen and not host.asked and not host.minted


@pytest.mark.parametrize(("method", "path"), [
    ("GET", "github/org/repo.git/HEAD"), ("GET", "github/org/repo.git/objects/info/packs"),
    ("GET", "github/org/%2e%2e/info/refs"), ("GET", "github/repo.git/info/refs"),
    ("GET", "bitbucket/org/repo.git/info/refs"), ("GET", "github/org/repo.git/info/lfs/objects/batch"),
    # Each of git's three requests has its own method, so a push cannot arrive as a question.
    ("GET", "github/org/repo.git/git-receive-pack"), ("POST", "github/org/repo.git/info/refs?service=git-receive-pack"),
])
async def test_only_git_clone_fetch_and_push_requests_are_sent_on(rig: SimpleNamespace, method: str, path: str) -> None:
    async with rig.broker() as cli:
        assert (await cli.request(method, "/git/" + path)).status_code == 403
        # Nothing but the service git asks for goes on with the connection's token.
        await cli.get("/git/gitlab/group/subgroup/project-7.git/info/refs?service=git-upload-pack&private_token=other")
    assert [path for _, path, _ in rig.host.seen] == ["/group/subgroup/project-7.git/info/refs?service=git-upload-pack"]


ALLOWED = update("refs/heads/moyai/session/a-fix") + b"0000"


@pytest.mark.parametrize(("body", "encoding"), [
    # A signed push names its refs elsewhere; a line that is not a ref update; a compressed body; and a body
    # the host would be told to read differently from how it was checked here.
    (b"000epush-cert\n0000", ""), (b"0008nope0000", ""), (b"\x1f\x8b\x08\x00garbage", "gzip"), (ALLOWED, "deflate"),
    # A list that ends where a looser reader than git's would say it does, with an update to main after it.
    (ALLOWED[:-4] + b"+000" + update("refs/heads/main") + b"0000", ""), (ALLOWED[:-4] + b"0x00", ""),
    # A length git's reader would not take.
    (b"+" + ALLOWED[1:], ""),
    # A list that never ends, and one longer than any push sends.
    (ALLOWED[:-4], ""), (ALLOWED[:-4] * 20_000 + b"0000", ""),
    # Options the push did not say it would send are not read as options, so they are not sent on unread.
    (update("refs/heads/moyai/session/a-fix", "\0push-options") + b"0000" + b"0006x\n", ""),
])
async def test_push_whose_ref_updates_cannot_be_read_is_not_sent_on(rig: SimpleNamespace, body: bytes, encoding: str) -> None:
    async with rig.broker() as cli:
        if encoding:
            cli.headers["content-encoding"] = encoding
        assert (await cli.post("/git/github/org/repo.git/git-receive-pack", content=body)).status_code == 400
        # The same push, said plainly, is sent on.
        cli.headers.pop("content-encoding", None)
        await cli.post("/git/github/org/repo.git/git-receive-pack", content=ALLOWED)
    assert [method + " " + path for method, path, _ in rig.host.seen] == ["POST /org/repo.git/git-receive-pack"]


@pytest.mark.skipif(shutil.which("gh") is None, reason="gh is not installed here")
async def test_gh_in_a_checkout_knows_its_repository_and_opens_a_pull_request_with_no_token_of_its_own(
    rig: SimpleNamespace,
) -> None:
    computer, host = rig.computer, rig.host
    assert not (await computer.git("clone", "-q", "https://github.com/org/repo")).returncode
    listed = await computer.run("gh", "pr", "list", cwd="repo")
    assert not listed.returncode, listed.stderr
    call, credential, sent = host.asked[-1]
    assert (call, credential) == ("POST /graphql", "Bearer read-code-read-pulls-1")
    assert (sent["variables"]["owner"], sent["variables"]["repo"]) == ("org", "repo")

    assert not (await computer.git("checkout", "-q", "-b", "moyai/session/a-fix", cwd="repo")).returncode
    await computer.commit("repo", "A fix")
    assert not (await computer.git("push", "-q", "-u", "origin", "moyai/session/a-fix", cwd="repo")).returncode
    opened = await computer.run("gh", "pr", "create", "--title", "A fix", "--body", "Fixes it.", cwd="repo")
    assert (opened.returncode, opened.stdout) == (0, "https://github.com/org/repo/pull/7\n"), opened.stderr
    call, credential, sent = host.asked[-1]
    assert (call, credential) == ("POST /graphql", "Bearer read-code-write-pulls-1") and "createPullRequest" in sent["query"]
    assert sent["variables"]["input"] | {"draft": False, "maintainerCanModify": True} == {
        "repositoryId": "R_1", "baseRefName": "main", "headRefName": "moyai/session/a-fix", "title": "A fix",
        "body": "Fixes it.", "draft": False, "maintainerCanModify": True,
    }
    assert not computer.holds("pulls-1", rig.request["key"])

    reviewed = await computer.run("gh", "api", "repos/org/repo/pulls/7/reviews", "-f", "event=APPROVE", cwd="repo")
    assert reviewed.returncode and "A chat does not review or merge pull requests." in reviewed.stdout + reviewed.stderr


async def test_github_api_gets_a_token_for_the_chats_repositories_that_cannot_push_or_merge(rig: SimpleNamespace) -> None:
    host = rig.host
    async with rig.broker() as cli:
        opened = await cli.post("/github/repos/org/repo/pulls?a=1&a=2", json={"title": "A fix"}, headers={"x-other": "1"})
        asked = await cli.post("/github/graphql", json={"query": "query { viewer { login } }"})
        changed = await cli.post("/github/GraphQL", json={"query": "mutation { createPullRequest { clientMutationId } }"})
    assert (opened.status_code, opened.json()) == (200, {"html_url": "https://github.com/org/repo/pull/7"})
    assert opened.headers["content-type"] == "application/json" and asked.json() == GRAPHQL
    # gh reads where the next page is; nothing else GitHub says about the token comes back.
    async with httpx.AsyncClient(base_url=rig.runner, headers={"host": "api.github.com"}) as gh:
        paged = await gh.get("/repos/org/repo/pulls?page=1")
    assert opened.headers["link"] == paged.headers["link"] == '<https://api.github.com/next>; rel="next"'
    assert "x-oauth-scopes" not in opened.headers and not {"x-oauth-scopes", "x-broker"} & set(paged.headers)
    # Of what the CLI sent, only what GitHub's API reads goes on, and the turn's key is not part of it.
    assert not any("x-other" in sent or rig.request["key"] in "".join(sent.values()) for sent in host.sent)
    del host.asked[-1], host.minted[-1]
    assert [(call, credential) for call, credential, _ in host.asked] == [
        ("POST /repos/org/repo/pulls?a=1&a=2", "Bearer read-code-write-pulls-1"),
        ("POST /graphql", "Bearer read-code-read-pulls-1"), ("POST /GraphQL", "Bearer read-code-write-pulls-1"),
    ] and changed.status_code == 200
    # Each token is for the chat's own repositories, and reads code at most: pushes stay with the git route.
    assert host.minted == [
        {"repository_ids": [1], "permissions": {"contents": "read", "pull_requests": level}}
        for level in ("write", "read", "write")
    ]

    # GitHub is sent the document that was checked, not another reading of the same bytes.
    twice = b'{"query": "mutation { addPullRequestReview { clientMutationId } }", "query": "query { viewer { login } }"}'
    async with rig.broker() as cli:
        form = {"content-type": "application/x-www-form-urlencoded"}
        assert (await cli.post("/github/graphql?query=mutation%7BaddPullRequestReview%7D", content=twice, headers=form)).status_code == 200
        assert json.loads(host.raw) == {"query": "query { viewer { login } }"} and b"Review" not in host.raw
        assert (host.asked[-1][0], host.sent[-1]["content-type"]) == ("POST /graphql", "application/json")
        nested = b'{"query": ' + b"[" * 100_000 + b"]" * 100_000 + b"}"
        assert (await cli.post("/github/graphql", content=nested)).status_code == 400
        # A chat's own GitHub sign-in is not the workspace's App: it opens nothing here.
        personal = Grant("personal", "github", 1, "", False, {"oauth": True})
        rig.turn.live["personal"] = personal
        rig.start_turn(grants=[personal])
        own = await cli.get("/github/repos/org/repo/pulls", headers={"authorization": "Bearer " + rig.request["key"]})
        assert (own.status_code, own.json()) == (403, {"message": "No GitHub connection selected for this chat allows that."})
        # A check of what needs the person's attention reads and changes nothing.
        rig.start_turn(attention=True)
        cli.headers["authorization"] = "Bearer " + rig.request["key"]
        assert (await cli.get("/github/repos/org/repo/pulls")).status_code == 200
        watching = await cli.post("/github/repos/org/repo/pulls", json={"title": "A fix"})
        # A turn that ends while its token is being made does not get to use it.
        host.minting = lambda: setattr(rig.turn, "over", True)
        late = await cli.get("/github/repos/org/repo/pulls")
    over = {"message": "This chat's turn is over, or its connections changed."}
    assert (watching.status_code, watching.json(), late.status_code, late.json()) == (403, over, 403, over)
    assert [call for call, _, _ in host.asked[4:]] == ["GET /repos/org/repo/pulls"]


async def test_request_cut_off_on_its_way_from_the_cli_is_not_passed_on_as_a_whole_one(rig: SimpleNamespace) -> None:
    arriving = iter([{"type": "http.request", "body": b'{"title": ', "more_body": True}, {"type": "http.disconnect"}])

    async def receive() -> dict[str, Any]:
        return next(arriving)

    async def send(_message: dict[str, Any]) -> None:
        raise AssertionError("A cut-off request has no answer.")

    with pytest.raises(ConnectionError, match="cut off"):
        await runner.Repositories(rig.request, runner.McpRelay())({
            "type": "http", "method": "PATCH", "raw_path": b"/repos/org/repo/pulls/7", "query_string": b"",
            "headers": [(b"host", b"api.github.com"), (b"content-type", b"application/json")],
        }, receive, send)
    assert not rig.host.minted and not rig.host.asked


async def test_github_connection_that_cannot_be_used_is_said_so(rig: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    async def gone(_call: Any) -> Any:
        raise TypeError("The installation is no longer saved.")

    monkeypatch.setattr(rig.connections.execution, "call", gone)
    async with rig.broker() as cli:
        unusable = await cli.get("/github/repos/org/repo/pulls")
    assert (unusable.status_code, unusable.json()) == (502, {"message": "The GitHub connection could not be used."})
    assert not rig.host.asked


@pytest.mark.parametrize(("method", "path", "document"), [
    ("POST", "repos/org/repo/pulls/7/reviews", None), ("PUT", "repos/org/repo/pulls/7/reviews/1/events", None),
    ("POST", "repos/org/repo/PULLS/7/Reviews", None), ("POST", "repos/org/repo/pulls/7/review%2573", None),
    ("POST", "repos/org/repo/pulls/7/../7/reviews", None), ("POST", "repos/org/repo/pulls/7/%2e/reviews", None),
    ("POST", "graphql", "mutation { addPullRequestReview(input: {event: APPROVE}) { clientMutationId } }"),
    ("POST", "GRAPHQL", "mutation { submitPullRequestReview(input: {}) { clientMutationId } }"),
    ("POST", "graphql", ["mutation { addPullRequestReview { clientMutationId } }"]),
    ("POST", "graphql", "mutation { resolveReviewThread(input: {}) { clientMutationId } }"),
    # However the address spells GraphQL, it is the document that is checked.
    ("POST", "graphql%3F", "mutation { addPullRequestReview { clientMutationId } }"),
    ("POST", "graphql%23", "mutation { addPullRequestReview { clientMutationId } }"),
    ("POST", "graphql%09", "mutation { addPullRequestReview { clientMutationId } }"),
    ("POST", "graphql%20", "mutation { addPullRequestReview { clientMutationId } }"),
    # Nothing a chat does merges: GitHub's token would refuse these, and so does the broker.
    ("PUT", "repos/org/repo/pulls/7/merge", None), ("PUT", "repos/org/repo/pulls/7/update-branch", None),
    ("POST", "repos/org/repo/merges", None),
    ("POST", "graphql", "mutation { mergePullRequest(input: {}) { clientMutationId } }"),
    ("POST", "graphql", "mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }"),
    ("POST", "graphql", "mutation { enqueuePullRequest(input: {}) { clientMutationId } }"),
    ("POST", "graphql", "mutation { updatePullRequestBranch(input: {}) { clientMutationId } }"),
    ("POST", "graphql", "mutation { mergeBranch(input: {}) { clientMutationId } }"),
])
async def test_github_api_is_not_asked_to_review_or_merge_a_pull_request(
    rig: SimpleNamespace, method: str, path: str, document: Any,
) -> None:
    async with rig.broker() as cli:
        # What is checked is the document itself, however its text is written down.
        content = json.dumps({"query": document}).replace("Review", "\\u0052eview") if document else ""
        refused = await cli.request(method, "/github/" + path, content=content)
        assert refused.status_code in (400, 403)
        # Reading reviews is a question, not a review.
        assert (await cli.get("/github/repos/org/repo/pulls/7/reviews")).status_code == 200
        read = {"query": "query { repository { pullRequest { reviews { nodes { ... on PullRequestReview { state } } } } } }"}
        assert (await cli.post("/github/graphql", json=read)).status_code == 200
    assert [call for call, _, _ in rig.host.asked] == ["GET /repos/org/repo/pulls/7/reviews", "POST /graphql"]
