"""Real git and gh, set up as the runner sets them up, through the runner and the broker to a stand-in host."""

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
from unittest.mock import AsyncMock

import httpx
import pytest
import uvicorn
from app.db import Store
from app.security import Security as SourceSecurity
from cryptography.fernet import Fernet
from fastapi import FastAPI, HTTPException
from test_harness_turn import runner
from test_product_connections import github_accounts, gitlab_accounts
from test_product_identity import settings_for

from moyai import personal_oauth, product_git_routes
from moyai.contracts import Grant, RunScope
from moyai.product_connections import ProductConnections
from moyai.product_inference_routes import turn_key
from moyai.security import Security

PRIVATE = {"org/repo", "org/secret", "group/subgroup/project-7"}
OVER = "This execution has been stopped or superseded."
# What GitHub's GraphQL answers here, whatever was asked: the repository, with no pull request yet, and a new one.
GRAPHQL = {"data": {
    "repository": {
        "id": "R_1", "name": "repo", "owner": {"login": "org"}, "defaultBranchRef": {"name": "main"},
        "viewerPermission": "WRITE",
        "pullRequests": {"totalCount": 0, "nodes": [], "pageInfo": {"hasNextPage": False, "endCursor": ""}},
    },
    "createPullRequest": {"pullRequest": {"id": "PR_7", "url": "https://github.com/org/repo/pull/7"}},
}}
QUIET = {"PATH": os.environ["PATH"], "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_SYSTEM": "/dev/null", "GIT_TERMINAL_PROMPT": "0"}


class Host:
    """GitHub or GitLab: `git http-backend` over repositories on disk, a sign-in asked for the private ones, and
    the few API calls made here. It records what each request carried."""

    def __init__(self, root: Path) -> None:
        self.root, self.address = root, ""
        # Each git request with its credential, each API call with its credential and body, and every request's headers.
        self.seen, self.asked, self.sent = list[tuple[str, str]](), list[tuple[str, str, bytes]](), list[dict[str, str]]()
        # The tokens asked for, and GitLab's word on which project has the selected id.
        self.minted, self.project, self.revoked = list[Any](), "group/subgroup/project-7", set[str]()

    def create(self, name: str) -> None:
        path, work = self.root / (name + ".git"), self.root / "work" / name
        work.mkdir(parents=True)
        (work / "README.md").write_text(name + "\n")
        author = ["-c", "user.name=Host", "-c", "user.email=host@example.test"]
        for command in (
            ["init", "-q", "-b", "main"], ["add", "."], [*author, "commit", "-q", "-m", "First"],
            ["clone", "-q", "--bare", ".", str(path)],
        ):
            subprocess.run(["git", *command], cwd=work, check=True, env=QUIET)
        # As GitLab does, it takes push options; `options` holds the ones the last push arrived with.
        subprocess.run(["git", "config", "receive.advertisePushOptions", "true"], cwd=path, check=True, env=QUIET)
        hook = path / "hooks" / "pre-receive"
        hook.write_text("#!/bin/sh\ncat > /dev/null\nenv | grep '^GIT_PUSH_OPTION_[0-9]' | sort > options\nexit 0\n")
        hook.chmod(0o755)

    async def git(self, repository: str, *command: str) -> str:
        return await asyncio.to_thread(
            subprocess.check_output, ["git", *command], cwd=self.root / (repository + ".git"), env=QUIET, text=True,
        )

    def credential(self, request: int = -1) -> str:
        return base64.b64decode(self.seen[request][1].removeprefix("Basic ")).decode()

    def api(self, call: str, credential: str, body: bytes) -> Any:
        """What GitHub's or GitLab's API answers; nothing for a git request."""
        path = call.split()[1]
        if not path.startswith(("/app/", "/api/v4/", "/graphql", "/repos/")):
            return None
        if path.endswith("/access_tokens"):
            # GitHub's token service: the token says what it was made for.
            self.minted.append(json.loads(body))
            allowed, repositories = self.minted[-1]["permissions"], "-".join(map(str, self.minted[-1]["repository_ids"]))
            return {"token": f"{allowed['contents']}-code-{allowed['pull_requests']}-pulls-{repositories}",
                    "expires_at": "2099-01-01T00:00:00Z"}
        if path.startswith("/api/v4/projects/"):
            return {"id": 7, "path_with_namespace": self.project, "web_url": f"{self.address}/{self.project}"}
        self.asked.append((call, credential, body))
        return {"html_url": "https://github.com/org/repo/pull/7"} if path.startswith("/repos/") else GRAPHQL

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        async def reply(status: int, content: bytes, headers: dict[str, str]) -> None:
            fields = [(name.lower().encode(), value.encode()) for name, value in headers.items()]
            await send({"type": "http.response.start", "status": status, "headers": fields})
            await send({"type": "http.response.body", "body": content})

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
            status = 401 if headers.get("authorization") in self.revoked else 200
            return await reply(status, json.dumps(answer).encode(), {"content-type": "application/json", "x-oauth-scopes": "repo"})
        self.seen.append((call, headers.get("authorization", "")))
        if scope["path"].split(".git/")[0].strip("/") in PRIVATE and headers.get("authorization") in {None, *self.revoked}:
            return await reply(401, b"", {"www-authenticate": "Basic"})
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
        await reply(int(fields.pop("Status", "200").split()[0]), content, fields)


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

    def __init__(self, home: Path, state: Path) -> None:
        self.home, self.state, self.environment = home, state, {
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
        """Whether any of these is in the computer or in what the runner wrote for the turn."""
        kept = b"".join(path.read_bytes() for folder in (self.home, self.state) for path in folder.rglob("*") if path.is_file())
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
    turn = SimpleNamespace(over=False, own=list[Grant]())

    async def authorize(scope: RunScope) -> list[Any]:
        if turn.over:
            raise HTTPException(403, OVER)
        live = {grant.id: grant for grant in [*await connections.resolve_grants(scope.actor_id, ["github", "gitlab"]), *turn.own]}
        current = [live[grant.id] for grant in scope.grants if grant.id in live]
        if [(grant.id, grant.revision) for grant in current] != [(grant.id, grant.revision) for grant in scope.grants]:
            raise PermissionError("Connection access changed. Start a fresh authorized turn.")
        return current

    connections = ProductConnections(
        SimpleNamespace(store_proxy=store, security=SourceSecurity(settings), settings=settings),
        SimpleNamespace(authorize_scope=authorize),
    )
    installation = github_accounts(connections, 1)
    connections.connectors.github.remember_repository({"id": 1, "full_name": "org/repo", "owner": {"id": 1}}, installation)
    # The App's signing key is not here; the stand-in token service takes any.
    monkeypatch.setattr(connections.connectors.github, "app_jwt", lambda config=None: "app-jwt")
    service = SimpleNamespace(database=SimpleNamespace(
        security=Security(Fernet.generate_key()), settings=SimpleNamespace(computer_lifetime=60), authorize_scope=authorize,
    ))
    app = FastAPI()
    app.include_router(product_git_routes.product_git_routes(
        SimpleNamespace(product_inference=service, product_connections=connections),
    ))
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
            gitlab_accounts(connections, origin=address, ids=(7,))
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
                    host=host, gitlab=address, computer=Computer(tmp_path / "computer", state), turn=turn, request=request,
                    start_turn=start_turn, connections=connections, store=store, grants=grants,
                    broker=lambda: httpx.AsyncClient(
                        base_url=request["gateway"], headers={"authorization": "Bearer " + request["key"]},
                    ),
                )
    finally:
        store.close()
        shutil.rmtree(state)


async def test_cli_clones_and_pushes_with_the_chats_connection_and_the_computer_holds_no_credential(rig: SimpleNamespace) -> None:
    computer, host = rig.computer, rig.host
    await host.git("org/repo", "branch", "moyai/other/work", "main")
    cloned = await computer.git("clone", "-q", "https://github.com/org/repo")
    assert not cloned.returncode, cloned.stderr
    # The host got the connection's read token for that repository, added by the broker, and no other question.
    assert {call for call, _ in host.seen} == {
        "GET /org/repo.git/info/refs?service=git-upload-pack", "POST /org/repo.git/git-upload-pack",
    }
    assert host.credential() == "x-access-token:read-code-read-pulls-1"
    await computer.commit("repo", "A fix")
    pushed = await computer.git("push", "-q", "origin", "HEAD:refs/heads/moyai/session/a-fix", cwd="repo")
    assert not pushed.returncode, pushed.stderr
    assert host.credential() == "x-access-token:write-code-write-pulls-1"
    # Where a push may write is the host's to decide: main, a tag and another chat's branch go to it as they are.
    for refs in (["HEAD:main", "HEAD:refs/tags/v1"], ["--force", "HEAD:moyai/other/work"]):
        assert not (await computer.git("push", "-q", "origin", *refs, cwd="repo")).returncode
    assert await host.git("org/repo", "for-each-ref", "--format=%(refname) %(subject)") == (
        "refs/heads/main A fix\nrefs/heads/moyai/other/work A fix\nrefs/heads/moyai/session/a-fix A fix\nrefs/tags/v1 A fix\n"
    )
    # The checkout names GitHub, which is how gh knows it. No token and no key is in the computer or in what the
    # runner wrote, and the turn's key never reaches the host.
    assert (await computer.git("remote", "get-url", "origin", cwd="repo")).stdout == "http://github.com/org/repo\n"
    assert not computer.holds("pulls-1", rig.request["key"])
    assert not any(rig.request["key"] in value for sent in host.sent for value in sent.values())
    # A repository no selected connection covers goes on without a credential, as if git had asked the host itself.
    del host.seen[:]
    assert not (await computer.git("clone", "-q", "https://github.com/org/public")).returncode
    refused = await computer.git("clone", "-q", "https://github.com/org/secret")
    assert refused.returncode and "No GitHub connection selected for this chat allows reading org/secret." in refused.stderr
    assert {credential for _, credential in host.seen} == {""}
    # Two connections for one repository do not say which one the chat means, as for the built-in agent.
    twice = RunScope("session", "turn", "google:owner", "test", 2 * await rig.connections.resolve_grants("google:owner", ["github"]))
    assert await product_git_routes.access(rig.connections, twice, "github", "", "org/repo", writing=False) == ("org/repo", {}, None)


async def test_only_what_git_asks_of_a_host_is_sent_on(rig: SimpleNamespace) -> None:
    async with rig.broker() as cli:
        for method, path in (
            ("POST", "github/org/repo.git/HEAD"), ("GET", "github/org/%2e%2e/info/refs"), ("GET", "github/repo.git/info/refs"),
            ("GET", "github/org/re%2540po.git/info/refs"), ("GET", "bitbucket/org/repo.git/info/refs"),
            # Each of git's three requests has its own method, so a push cannot arrive as a question.
            ("GET", "github/org/repo.git/git-receive-pack"), ("POST", "github/org/repo.git/info/refs?service=git-receive-pack"),
        ):
            assert (await cli.request(method, "/git/" + path)).status_code == 403, path
        assert not rig.host.seen
        # A push is sent on with nothing in its address but what git puts there.
        await cli.post("/git/github/org/repo.git/git-receive-pack?private_token=other", content=b"0000")
    assert [call for call, _ in rig.host.seen] == ["POST /org/repo.git/git-receive-pack"]


async def test_gitlab_project_is_pushed_with_its_connections_token_and_the_push_options_git_was_given(
    rig: SimpleNamespace, monkeypatch: pytest.MonkeyPatch,
) -> None:
    computer, host, guarded, transport = rig.computer, rig.host, list[Any](), product_git_routes.GitLabTransport
    # GitLab's address is the connection's own, so its requests go through the transport that vets where they land.
    monkeypatch.setattr(product_git_routes, "GitLabTransport", lambda **options: guarded.append(options) or transport(**options))
    # The token goes to the host the connection names now, whatever host the key's copy of the connection names.
    elsewhere = {"product": {"repository_id": 7, "base_url": "http://127.0.0.1:9"}}
    rig.start_turn(grants=[replace(grant, policy=grant.policy | elsewhere) for grant in rig.grants if grant.kind == "gitlab"])
    assert not (await computer.git("clone", "-q", rig.gitlab + "/group/subgroup/project-7.git", "project")).returncode
    await computer.commit("project", "A fix")
    # Any branch and any push option: GitLab decides what the connection's token may do with them.
    opened = await computer.git("push", "origin", "HEAD:main", "-o", "merge_request.create", "-o", "ci.skip", cwd="project")
    assert not opened.returncode, opened.stderr
    received = host.root / "group/subgroup/project-7.git" / "options"
    assert received.read_text() == "GIT_PUSH_OPTION_0=merge_request.create\nGIT_PUSH_OPTION_1=ci.skip\n"
    assert {host.credential(request) for request in range(len(host.seen))} == {"oauth2:synthetic-token"}
    assert guarded and all(options == {"allow_loopback_http": True} for options in guarded)
    # A connection that may push and may not open a merge request: GitLab would open one for the option all the same.
    limited, pkt = {"allowed_tools": ["checkout", "publish_branch"]}, product_git_routes.pkt
    rig.turn.own.extend(replace(grant, policy=grant.policy | limited) for grant in rig.grants)
    rig.start_turn()
    # A push this large is asked about first with an empty one, then sent in pieces.
    (computer.home / "project/large").write_bytes(os.urandom(2_000_000))
    await computer.commit("project", "More")
    # GitLab takes `mr` for `merge_request`, and dots and blanks before the name.
    refused = await computer.git("push", "origin", "HEAD:main", "HEAD:other", "-o", "ci.skip", "-o", ".. mr .title=More", cwd="project")
    assert refused.returncode and all(
        f"! [remote rejected] HEAD -> {branch} ({product_git_routes.NO_MERGE_REQUEST.decode()})" in refused.stderr for branch in ("main", "other")
    ), refused.stderr
    reached = len(host.seen)
    update, asks = b"%b %b refs/heads/main" % (b"0" * 40, b"1" * 40), b"0000" + pkt(b"merge_request.create") + b"0000"
    async with rig.broker() as cli:
        for content, status in (
            # A client that reads no report is told another way, wherever it said that the push has options.
            *((pkt(update) + pkt(update + b"\0push-options " + offered) + asks, 403) for offered in (b"report-status", b"side-band-64k")),
            # A push from a shallow clone begins with lines that are not ref updates.
            (pkt(b"shallow " + b"1" * 40) + pkt(update + b"\0push-options report-status side-band-64k") + asks, 200),
            # What is not a push as git writes one goes nowhere: cut short, a length git reads as the end of a section
            # (there are two), one that is no length, and more updates than are read.
            (pkt(update + b"\0push-options") + b"0000" + pkt(b"ci.skip"), 400), (b"00010" + b"x" * 12 + b"0000", 400),
            (b"000200" + b"x" * 508 + b"0000", 400), (b"+0x40000", 400), (pkt(b"x" * 60_000) * 18 + b"0000", 400),
        ):
            answer = await cli.post("/git/gitlab/group/subgroup/project-7.git/git-receive-pack", content=content)
            assert answer.status_code == status, content[:60]
        assert len(host.seen) == reached and "A fix" in await host.git("group/subgroup/project-7", "log", "-1", "--format=%s", "main")
        # A megabyte of updates is still read and sent on. The host is told of no encoding it would undo before it
        # reads a push that was read here.
        large = pkt(b"x" * 60_000) * 17 + b"0000"
        await cli.post("/git/gitlab/group/subgroup/project-7.git/git-receive-pack", content=large, headers={"content-encoding": "gzip"})
        assert len(host.seen) == reached + 1 and "content-encoding" not in host.sent[-1]
    # Its other pushes and its fetches go on as git sent them.
    assert not (await computer.git("push", "-q", "origin", "HEAD:main", "-o", "ci.skip", cwd="project")).returncode
    assert received.read_text() == "GIT_PUSH_OPTION_0=ci.skip\n" and "More" in await host.git("group/subgroup/project-7", "log", "-1", "--format=%s", "main")
    assert not (await computer.git("fetch", "-q", "origin", cwd="project")).returncode
    # GitHub opens nothing for a push option, so a GitHub connection with the same list is not read.
    assert not (await computer.git("clone", "-q", "https://github.com/org/repo")).returncode
    await computer.commit("repo", "A fix")
    assert not (await computer.git("push", "-q", "origin", "HEAD:main", "-o", "mr.create", cwd="repo")).returncode
    # The selected project was renamed, and its old path may now be another project the token also reaches.
    host.project = "group/renamed"
    del host.seen[:]
    moved = await computer.git("ls-remote", "origin", cwd="project")
    assert moved.returncode and "The connection for that repository could not be used." in moved.stderr and not host.seen


async def test_read_only_connection_does_not_push_and_a_turn_that_is_over_reaches_no_host(rig: SimpleNamespace) -> None:
    computer, host = rig.computer, rig.host
    rig.store.execute("INSERT INTO connection_policies(provider,enabled,read_only) VALUES('github',1,1)")
    # The policy change made new grants; this turn started after it.
    rig.start_turn(grants=await rig.connections.resolve_grants("google:owner", ["github", "gitlab"]))
    assert not (await computer.git("clone", "-q", "https://github.com/org/repo")).returncode
    await computer.commit("repo", "A fix")
    pushed = await computer.git("push", "origin", "HEAD:refs/heads/moyai/session/a-fix", cwd="repo")
    assert pushed.returncode and "No GitHub connection selected for this chat allows pushing to org/repo." in pushed.stderr
    async with rig.broker() as cli:
        # gh reads its pull requests and changes none.
        assert (await cli.get("/github/repos/org/repo/pulls")).status_code == 200
        written = await cli.post("/github/repos/org/repo/pulls", json={"title": "A fix"})
        assert (written.status_code, written.json()["message"]) == (403, "No GitHub connection selected for this chat allows that.")
        assert all("write" not in asked["permissions"].values() for asked in host.minted)

        rig.turn.over, reached = True, (len(host.seen), len(host.asked), len(host.minted))
        stopped = await computer.git("clone", "-q", "https://github.com/org/public")
        over = await cli.get("/github/repos/org/repo/pulls")
        assert stopped.returncode and OVER in stopped.stderr and (over.status_code, over.json()) == (403, {"message": OVER})
        # A key that is not this turn's.
        rig.turn.over = False
        cli.headers["authorization"] += "x"
        assert (await cli.get("/github/repos/org/repo/pulls")).status_code == 403
        assert (await cli.get("/git/github/org/public.git/info/refs?service=git-upload-pack")).status_code == 403
    assert (len(host.seen), len(host.asked), len(host.minted)) == reached


async def test_persons_own_github_sign_in_acts_as_them_with_no_limit_added_here(rig: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    computer, host, own = rig.computer, rig.host, Grant("own", "github", 1, "", False, {"oauth": True})
    # The saved sign-in is read as the built-in agent reads it; this stands in for what it holds.
    monkeypatch.setattr(personal_oauth, "credentials", AsyncMock(return_value={"access_token": "the-persons-own-token"}))
    rig.turn.own.append(own)
    rig.start_turn(grants=[own, *rig.grants])  # GitLab is still reached with the workspace's connection, never with this token.
    listed = await computer.git("ls-remote", rig.gitlab + "/group/subgroup/project-7.git")
    assert (listed.returncode, host.credential()) == (0, "oauth2:synthetic-token")
    # Any repository GitHub lets them reach and any branch of it, not a list or a naming rule of Moyai's.
    assert not (await computer.git("clone", "-q", "https://github.com/org/secret")).returncode
    await computer.commit("secret", "A fix")
    assert not (await computer.git("push", "-q", "origin", "HEAD:main", cwd="secret")).returncode
    assert host.credential() == "x-access-token:the-persons-own-token" and not computer.holds("the-persons-own-token")
    async with rig.broker() as cli:
        # A merge is theirs to make, with their own token and none made by the App.
        assert (await cli.put("/github/repos/org/secret/pulls/7/merge")).status_code == 200
        assert host.asked == [("PUT /repos/org/secret/pulls/7/merge", "Bearer the-persons-own-token", b"")] and not host.minted
        # GitHub turned their token down: they are told to reconnect it, not that nothing is selected.
        host.revoked = {"Bearer the-persons-own-token", "Basic " + base64.b64encode(b"x-access-token:the-persons-own-token").decode()}
        said = [(await computer.git("ls-remote", "origin", cwd="secret")).stderr, (await cli.get("/github/repos/org/secret/pulls")).text]
        assert all("Reconnect it in Settings." in answer for answer in said), said
        host.revoked.clear()
        # Where the workspace made GitHub read-only they read and change nothing, and are told why.
        rig.store.execute("INSERT INTO connection_policies(provider,enabled,read_only) VALUES('github',1,1)")
        rig.start_turn(grants=[own])
        cli.headers["authorization"] = "Bearer " + rig.request["key"]
        refused = (await computer.git("push", "origin", "HEAD:refs/heads/more", cwd="secret")).stderr
        answers = [await cli.get("/github/repos/org/secret/pulls"), await cli.put("/github/repos/org/secret/pulls/7/merge")]
        assert "This provider is read only in the workspace." in refused and [answer.status_code for answer in answers] == [200, 403]
    rig.start_turn(grants=[own], surface="automation")  # A run of their own automation acts as them too.
    assert not (await computer.git("ls-remote", "https://github.com/org/secret")).returncode


async def test_persons_own_gitlab_sign_in_reaches_the_gitlab_they_signed_in_to_as_them(rig: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    # A list of allowed actions is for a workspace connection: none holds the person's own sign-in to anything.
    policy = {"oauth": True, "product": None, "allowed_tools": ["checkout"]}
    computer, host, own = rig.computer, rig.host, Grant("own", "gitlab", 1, "", False, policy)
    monkeypatch.setattr(personal_oauth, "credentials", AsyncMock(return_value={"access_token": "the-persons-own-token"}))
    rig.connections.settings.gitlab_oauth_base_url = rig.gitlab
    rig.turn.own.append(own)
    rig.start_turn(grants=[own])
    # A project the workspace's connection was never given, any branch of it and any push option: GitLab decides.
    assert not (await computer.git("clone", "-q", rig.gitlab + "/org/secret.git")).returncode
    await computer.commit("secret", "A fix")
    assert not (await computer.git("push", "-q", "-o", "merge_request.create", "origin", "HEAD:main", cwd="secret")).returncode
    assert host.credential() == "oauth2:the-persons-own-token" and "merge_request.create" in (host.root / "org/secret.git/options").read_text()
    # It is not sent to GitHub, it stays out of the computer, and a Slack thread does not act as them.
    assert (await computer.git("ls-remote", "https://github.com/org/repo")).returncode and not host.seen[-1][1]
    assert not computer.holds("the-persons-own-token")
    rig.start_turn(grants=[own, *rig.grants], surface="slack")
    assert "No GitLab connection selected for this chat allows reading org/secret." in (await computer.git("ls-remote", "origin", cwd="secret")).stderr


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
    assert (json.loads(sent)["variables"]["owner"], json.loads(sent)["variables"]["repo"]) == ("org", "repo")
    assert not (await computer.git("checkout", "-q", "-b", "moyai/session/a-fix", cwd="repo")).returncode
    await computer.commit("repo", "A fix")
    assert not (await computer.git("push", "-q", "-u", "origin", "moyai/session/a-fix", cwd="repo")).returncode
    opened = await computer.run("gh", "pr", "create", "--title", "A fix", "--body", "Fixes it.", cwd="repo")
    assert (opened.returncode, opened.stdout) == (0, "https://github.com/org/repo/pull/7\n"), opened.stderr
    call, credential, sent = host.asked[-1]
    assert (call, credential) == ("POST /graphql", "Bearer write-code-write-pulls-1") and b"createPullRequest" in sent
    assert json.loads(sent)["variables"]["input"]["headRefName"] == "moyai/session/a-fix" and not computer.holds("pulls-1")
    reviewed = await computer.run("gh", "api", "repos/org/repo/pulls/7/reviews", "-f", "event=APPROVE", cwd="repo")
    assert not reviewed.returncode and host.asked[-1][0] == "POST /repos/org/repo/pulls/7/reviews", reviewed.stderr


async def test_github_api_gets_a_token_for_code_and_pull_requests_in_the_chats_repositories(rig: SimpleNamespace) -> None:
    host, review = rig.host, "mutation { addPullRequestReview { clientMutationId } }"
    async with rig.broker() as cli:
        opened = await cli.post("/github/repos/org/repo/pulls?a=1&a=2", json={"title": "A fix"}, headers={"x-other": "1"})
        # GitHub is sent the document that was checked, not another reading of the same bytes.
        twice = b'{"query": "%s", "query": "query { viewer { login } }"}' % review.encode()
        assert (await cli.post("/github/graphql?query=mutation%7BaddPullRequestReview%7D", content=twice)).status_code == 200
        # A review and a merge go on to GitHub, which decides: nothing here refuses them.
        assert (await cli.post("/github/graphql", json={"query": review})).status_code == 200
        assert (await cli.put("/github/repos/org/repo/pulls/7/merge")).status_code == 200
        # An address GitHub could read another way, or a request that is not a GraphQL document, goes nowhere.
        for path, content in (("repos/org/repo/pulls/7/%2e/reviews", ""), ("graphql%3F", "{}"), ("graphql", '{"query": []}')):
            assert (await cli.post("/github/" + path, content=content)).status_code in (400, 403), path
        # With a second repository whose connection may open pull requests and not push, the token changes no code in either.
        github = next(grant for grant in rig.grants if grant.kind == "github")
        other = {"allowed_tools": ["open_pull_request"], "product": github.policy["product"] | {"repository_id": 2}}
        rig.turn.own.append(replace(github, id="other", policy=github.policy | other))
        rig.start_turn(grants=[*rig.grants, rig.turn.own[-1]])
        cli.headers["authorization"] = "Bearer " + rig.request["key"]
        assert (await cli.put("/github/repos/org/repo/pulls/7/merge")).status_code == 200
    assert (opened.status_code, opened.json()) == (200, {"html_url": "https://github.com/org/repo/pull/7"})
    # Of what the CLI sent, only what GitHub's API reads goes on, and what GitHub says about the token does not come back.
    assert not any("x-other" in sent or rig.request["key"] in "".join(sent.values()) for sent in host.sent)
    assert opened.headers["content-type"] == "application/json" and "x-oauth-scopes" not in opened.headers
    assert [(call, credential) for call, credential, _ in host.asked] == [
        ("POST /repos/org/repo/pulls?a=1&a=2", "Bearer write-code-write-pulls-1"), ("POST /graphql", "Bearer read-code-read-pulls-1"),
        ("POST /graphql", "Bearer write-code-write-pulls-1"), ("PUT /repos/org/repo/pulls/7/merge", "Bearer write-code-write-pulls-1"),
        ("PUT /repos/org/repo/pulls/7/merge", "Bearer read-code-write-pulls-1-2"),
    ] and host.asked[1][2] == b'{"query": "query { viewer { login } }"}'
    # Each token is for the chat's own repositories, and for code and pull requests alone.
    assert host.minted == [{"repository_ids": ids, "permissions": {"contents": code, "pull_requests": pulls}} for ids, code, pulls in (
        ([1], "write", "write"), ([1], "read", "read"), ([1], "write", "write"), ([1], "write", "write"), ([1, 2], "read", "write"),
    )]
