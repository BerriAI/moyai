"""Runs inside the session computer: one coding-CLI turn, driven through that CLI's own interface.

Claude Code runs through the Claude Agent SDK, Codex through the Codex SDK and OpenCode through its
own server, so the tools, settings and conversation history are the CLI's own.

The CLI sends its model requests to Moyai's model broker itself, with the key the turn
request carries. That key is good for this turn only; the broker adds the gateway's.

One JSON object per line. stdin carries the turn request, then the trusted worker's
responses and any message the person sends while the turn runs. stdout carries agent
events and the CLI's MCP requests, which the worker makes. This file is copied
into the workspace image and must not import Moyai.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import fcntl
import itertools
import json
import os
import socket
import sys
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path
from typing import Any

# The id of the CLI's own conversation, which a follow-up message continues.
STATE = Path.home() / ".moyai" / "cli-session"
# Seconds a turn waits for the previous turn's CLI to exit. After Stop that can take until the worker's next
# heartbeat. A CLI left behind by a worker that was lost must not hold the chat up for longer.
EXIT_WAIT = 30
# The environment variable Codex reads its key from.
CODEX_KEY = "MOYAI_TURN_KEY"
# Codex items that are the conversation itself, not work to show as a tool row.
CODEX_CONVERSATION = {"userMessage", "reasoning", "plan", "hookPrompt", "contextCompaction"}
# What a Codex work item was asked to do; its other fields are progress and bookkeeping.
CODEX_INPUT = ("command", "cwd", "changes", "server", "arguments", "query", "path", "prompt")
LINE_LIMIT = 64 * 1024 * 1024
MCP_HEADERS = {b"accept", b"content-type", b"last-event-id", b"mcp-protocol-version", b"mcp-session-id"}
# What a request from git or gh says about its own connection, or that the runner says in its place.
OWN = {b"accept-encoding", b"authorization", b"connection", b"host", b"proxy-connection", b"transfer-encoding"}
# What the broker's answer says that git and gh read.
RETURNED = {b"content-type", b"link"}


def emit(**message: Any) -> None:
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


class McpRelay:
    """A loopback MCP server for each gateway connection, whose upstream is the worker at the other end of stdio."""

    def __init__(self) -> None:
        self.pending: dict[int, asyncio.Queue[dict[str, Any]]] = {}
        self.ids = itertools.count(1)
        self.steering: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            return
        if scope["method"] == "GET":
            # An MCP client asks this way for a stream the server may push on; the relay only answers requests.
            await send({"type": "http.response.start", "status": 405, "headers": []})
            await send({"type": "http.response.body", "body": b""})
            return
        body = b""
        while True:
            message = await receive()
            body += message.get("body", b"")
            if not message.get("more_body"):
                break
        request_id = next(self.ids)
        replies = self.pending[request_id] = asyncio.Queue()
        emit(
            type="mcp_request", id=request_id, connection=scope["path"].removeprefix("/mcp/"),
            method=scope["method"], body=body.decode(),
            headers={name.decode(): value.decode() for name, value in scope["headers"] if name in MCP_HEADERS},
        )
        try:
            head = await replies.get()
            await send({
                "type": "http.response.start", "status": head["status"],
                "headers": [(name.encode(), value.encode()) for name, value in head["headers"].items()],
            })
            while "data" in (reply := await replies.get()):
                await send({"type": "http.response.body", "body": base64.b64decode(reply["data"]), "more_body": True})
            await send({"type": "http.response.body", "body": b""})
        finally:
            del self.pending[request_id]

    async def deliver(self, reader: asyncio.StreamReader) -> None:
        """Route the worker's replies until it closes stdin, which also means Stop."""
        while line := await reader.readline():
            reply = json.loads(line)
            # A message the person sent while the turn runs: its id, and the text to steer the CLI with.
            if "steer" in reply:
                self.steering.put_nowait(reply)
            elif replies := self.pending.get(reply["id"]):
                replies.put_nowait(reply)


def remember(session: str) -> str:
    """Save the CLI's conversation id as soon as it is known, so the next message continues a stopped turn too."""
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(session)
    return session


@contextlib.asynccontextmanager
async def steered(steering: asyncio.Queue[dict[str, Any]], send: Callable[[str], Awaitable[Any]]) -> AsyncIterator[None]:
    """While the turn runs, pass each message the person sends to the CLI's own steering.

    The worker is told whether the CLI took it, and keeps a message it did not take for the next turn.
    """
    async def forward() -> None:
        while True:
            message = await steering.get()
            try:
                await send(message["steer"])
            except Exception:  # noqa: BLE001 - whatever the reason, the CLI did not take the message
                emit(type="steered", id=message["id"], accepted=False)
            else:
                emit(type="steered", id=message["id"], accepted=True)

    forwarding = asyncio.create_task(forward())
    try:
        yield
    finally:
        forwarding.cancel()


def plain(content: Any) -> str:
    """A tool result as text: Claude Code reports either a string or a list of content blocks."""
    return content if isinstance(content, str) else "\n".join(block.get("text", "") for block in content or ())


async def claude_code(
    request: dict[str, Any], servers: dict[str, str], session: str | None,
    steering: asyncio.Queue[dict[str, Any]],
) -> dict[str, Any]:
    from claude_agent_sdk import (
        AssistantMessage,
        ClaudeAgentOptions,
        ClaudeSDKClient,
        ResultMessage,
        StreamEvent,
        SystemMessage,
        ToolResultBlock,
        ToolUseBlock,
        UserMessage,
    )

    options = ClaudeAgentOptions(
        cwd=request["workdir"], model=request["model"], resume=session, permission_mode="bypassPermissions",
        # Without the preset the SDK starts Claude Code with an empty system prompt.
        system_prompt={"type": "preset", "preset": "claude_code"}, include_partial_messages=True,
        mcp_servers={name: {"type": "http", "url": url} for name, url in servers.items()},
        env={
            "ANTHROPIC_BASE_URL": request["gateway"], "ANTHROPIC_AUTH_TOKEN": request["key"],
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        },
    )
    waiting: set[str] = set()
    answers: list[str] = []
    tokens = {"input_tokens": 0, "output_tokens": 0}
    async with ClaudeSDKClient(options) as client:
        async def send(text: str) -> None:
            # Claude Code answers a message it takes while writing its answer in a turn of its own. Each
            # message carries an id and each result names the messages it covers, so none is left unanswered,
            # and the turn's answer is every one of those answers.
            waiting.add(identity := str(uuid.uuid4()))

            async def message() -> AsyncIterator[dict[str, Any]]:
                yield {
                    "type": "user", "uuid": identity, "parent_tool_use_id": None,
                    "message": {"role": "user", "content": text},
                }

            await client.query(message())

        await send(request["prompt"])
        try:
            async with steered(steering, send):
                async for message in client.receive_messages():
                    if isinstance(message, SystemMessage) and message.subtype == "init":
                        remember(message.data["session_id"])
                    elif isinstance(message, StreamEvent):
                        delta = message.event.get("delta", {})
                        if message.parent_tool_use_id is None and delta.get("type") == "text_delta":
                            emit(type="text", delta=delta["text"])
                    elif isinstance(message, (AssistantMessage, UserMessage)) and isinstance(message.content, list):
                        for block in message.content:
                            if isinstance(block, ToolUseBlock):
                                emit(type="tool_call", id=block.id, name=block.name, input=block.input)
                            elif isinstance(block, ToolResultBlock):
                                emit(
                                    type="tool_result", id=block.tool_use_id, output=plain(block.content),
                                    failed=bool(block.is_error),
                                )
                    elif isinstance(message, ResultMessage):
                        usage = message.usage or {}
                        tokens["input_tokens"] += sum(usage.get(name) or 0 for name in (
                            "input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens",
                        ))
                        tokens["output_tokens"] += usage.get("output_tokens") or 0
                        waiting.difference_update(message.user_message_uuids or [message.user_message_uuid])
                        if message.is_error:
                            return {"failed": True, **tokens, "text": message.result or "; ".join(message.errors or ())}
                        answers.append(message.result or "")
                        if not waiting:
                            return {"failed": False, **tokens, "text": "\n\n".join(filter(None, answers))}
        except asyncio.CancelledError:
            await client.interrupt()
            raise
    raise RuntimeError("Claude Code ended without a result")


async def codex(
    request: dict[str, Any], servers: dict[str, str], session: str | None,
    steering: asyncio.Queue[dict[str, Any]],
) -> dict[str, Any]:
    from openai_codex import ApprovalMode, AsyncCodex, Sandbox

    settings: dict[str, Any] = {
        "model": request["model"], "model_provider": "moyai", "cwd": request["workdir"],
        # The computer is the sandbox, and nobody is there to approve a command or an MCP tool call.
        "sandbox": Sandbox.full_access, "approval_mode": ApprovalMode.deny_all,
        "config": {
            "model_providers": {"moyai": {
                "name": "Moyai", "base_url": request["gateway"] + "/v1", "wire_api": "responses", "env_key": CODEX_KEY,
            }},
            "mcp_servers": {
                name: {"url": url, "default_tools_approval_mode": "approve"} for name, url in servers.items()
            },
        },
    }
    text, failed, tokens = "", False, {"input_tokens": 0, "output_tokens": 0}
    answers: dict[str, str] = {}
    os.environ[CODEX_KEY] = request["key"]
    async with AsyncCodex() as client:
        thread = await (client.thread_resume(session, **settings) if session else client.thread_start(**settings))
        remember(thread.id)
        turn = await thread.turn(request["prompt"])
        try:
            async with steered(steering, turn.steer):
                async for event in turn.stream():
                    payload: Any = event.payload
                    if event.method == "item/agentMessage/delta":
                        emit(type="text", delta=payload.delta)
                    elif event.method in ("item/started", "item/completed"):
                        item = payload.item.root.model_dump(mode="json", exclude_none=True)
                        kind, item_id = item.pop("type"), item.pop("id")
                        if kind == "agentMessage":
                            text = item["text"]
                            # A message Codex takes just as it finishes an answer gets a second answer in the
                            # same turn. Both are the turn's answer. One it began and dropped stays empty.
                            if item.get("phase") == "final_answer":
                                answers[item_id] = text
                        elif kind in CODEX_CONVERSATION:
                            continue
                        elif event.method == "item/started":
                            emit(type="tool_call", id=item_id, name=item.get("tool", kind), input={
                                name: item[name] for name in CODEX_INPUT if name in item
                            })
                        else:
                            output = item.get("aggregated_output") or item.get("result") or item.get("error") or ""
                            emit(
                                type="tool_result", id=item_id, failed=item.get("status") in ("failed", "declined"),
                                output=output if isinstance(output, str) else json.dumps(output),
                            )
                    elif event.method == "thread/tokenUsage/updated":
                        for name in tokens:
                            tokens[name] += getattr(payload.token_usage.last, name)
                    elif event.method == "turn/completed" and payload.turn.error:
                        answers, text, failed = {}, payload.turn.error.message, True
        except asyncio.CancelledError:
            await turn.interrupt()
            raise
    # When the model does not mark which messages are answers, the last message is the answer, as in Codex's own SDK.
    return {"failed": failed, "text": "\n\n".join(filter(None, answers.values())) or text, **tokens}


async def opencode(
    request: dict[str, Any], servers: dict[str, str], session: str | None,
    steering: asyncio.Queue[dict[str, Any]],
) -> dict[str, Any]:
    import httpx

    config = {
        "model": "moyai/" + request["model"], "autoupdate": False,
        "provider": {"moyai": {
            "npm": "@ai-sdk/openai-compatible", "options": {"baseURL": request["gateway"] + "/v1", "apiKey": request["key"]},
            # OpenCode swaps every image for a note that the model cannot read it unless the model is declared to.
            "models": {request["model"]: {
                "attachment": True, "modalities": {"input": ["text", "image"], "output": ["text"]},
            }},
        }},
        "mcp": {name: {"type": "remote", "url": url} for name, url in servers.items()},
        # Nobody is there to approve a tool call or to answer a question.
        "permission": {"*": "allow", "question": "deny"},
    }
    server = await asyncio.create_subprocess_exec(
        "opencode", "serve", cwd=request["workdir"], stdout=asyncio.subprocess.PIPE,
        # The runner's own input carries the worker's replies; the server and the commands it runs must not read it.
        stdin=asyncio.subprocess.DEVNULL, env={**os.environ, "OPENCODE_CONFIG_CONTENT": json.dumps(config)},
    )
    assert server.stdout is not None
    try:
        # The server says "opencode server listening on <address>" once it is ready.
        while "listening on" not in (line := (await server.stdout.readline()).decode()):
            if not line:
                raise RuntimeError("OpenCode's server ended before it was ready")
        address = line.split()[-1]
        replies: dict[str, dict[str, Any]] = {}
        # What OpenCode wrote, and its replies that called a tool: their text is progress, the rest is the answer.
        texts: dict[str, dict[str, Any]] = {}
        working: set[str] = set()
        calls: set[str] = set()
        # The person's messages: how many were sent, and the ones OpenCode has taken.
        sent, taken = 0, set[str]()
        error = ""
        async with httpx.AsyncClient(base_url=address, timeout=None) as client, client.stream("GET", "/event") as events:
            session = session or remember((await client.post("/session", json={})).raise_for_status().json()["id"])

            async def prompt(text: str) -> None:
                nonlocal sent
                (await client.post(f"/session/{session}/prompt_async", json={
                    # Without it a chat goes on with the model of its last message, not the one picked for this one.
                    "model": {"providerID": "moyai", "modelID": request["model"]},
                    "parts": [{"type": "text", "text": text}],
                })).raise_for_status()
                sent += 1

            await prompt(request["prompt"])
            try:
                async with steered(steering, prompt):
                    async for line in events.aiter_lines():
                        event = json.loads(line.removeprefix("data:")) if line.startswith("data:") else {}
                        detail = event.get("properties", {})
                        if detail.get("sessionID") != session:
                            continue
                        part = detail.get("part", {})
                        if event["type"] == "message.updated" and detail["info"]["role"] == "assistant":
                            replies[detail["info"]["id"]] = detail["info"]
                        elif event["type"] == "message.updated":
                            taken.add(detail["info"]["id"])
                        elif event["type"] == "message.part.updated" and part["messageID"] in replies and part["type"] == "text":
                            texts[part["id"]] = part
                        elif event["type"] == "message.part.delta" and detail["partID"] in texts and detail["field"] == "text":
                            emit(type="text", delta=detail["delta"])
                        elif event["type"] == "message.part.updated" and part["type"] == "tool":
                            state = part["state"]
                            working.add(part["messageID"])
                            if state["status"] != "pending" and part["callID"] not in calls:
                                calls.add(part["callID"])
                                emit(type="tool_call", id=part["callID"], name=part["tool"], input=state["input"])
                            if state["status"] in ("completed", "error"):
                                emit(
                                    type="tool_result", id=part["callID"], failed=state["status"] == "error",
                                    output=state.get("output") or state.get("error") or "",
                                )
                        elif event["type"] == "session.error":
                            failure = detail.get("error") or {}
                            error = failure.get("data", {}).get("message") or failure.get("name") or "OpenCode failed"
                        # OpenCode's own rule for a finished turn: its newest message is a reply. A message it
                        # takes as it goes idle starts it again, so the turn ends once every message is answered.
                        elif event["type"] == "session.idle" and (
                            error or len(taken) >= sent and max(replies, default="") > max(taken, default="")
                        ):
                            break
            except asyncio.CancelledError:
                await client.post(f"/session/{session}/abort")
                raise
        tokens = [reply.get("tokens", {}) for reply in replies.values()]
        written = [part for part in texts.values() if part["text"]]
        return {
            "failed": bool(error),
            # A turn that ends on a tool call has only its progress to show.
            "text": error or "\n\n".join(
                part["text"] for part in [part for part in written if part["messageID"] not in working] or written[-1:]
            ),
            "input_tokens": sum(
                used.get("input", 0) + used.get("cache", {}).get("read", 0) + used.get("cache", {}).get("write", 0)
                for used in tokens
            ),
            "output_tokens": sum(used.get("output", 0) for used in tokens),
        }
    finally:
        server.terminate()
        await server.wait()


DRIVERS = {"claude_code": claude_code, "codex": codex, "opencode": opencode}


def hosts(request: dict[str, Any]) -> dict[str, str]:
    """Where in the broker each host of the chat's repository connections is, and GitHub's API beside GitHub."""
    connected = request.get("git", {})
    paths = {origin.partition("://")[2]: "/git/" + provider for origin, provider in connected.items()}
    return paths | ({"api.github.com": "/github"} if "github" in connected.values() else {})


class Repositories:
    """Passes what git and gh ask the hosts of the chat's repository connections on to the broker.

    The broker adds the connection's credential, so the computer holds none. git comes here as its proxy for
    those hosts and gh over a socket, each by a setting of its own. Anything else is for the MCP relay.
    """

    def __init__(self, request: dict[str, Any], relay: McpRelay) -> None:
        self.request, self.relay, self.hosts = request, relay, hosts(request)

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        host = dict(scope.get("headers", ())).get(b"host", b"")
        if host.decode() not in self.hosts:
            await self.relay(scope, receive, send)
            return
        import httpx

        async def body() -> AsyncIterator[bytes]:
            more = True
            while more:
                message = await receive()
                if message["type"] == "http.disconnect":
                    raise ConnectionError("The request was cut off.")
                more = message.get("more_body", False)
                yield message.get("body", b"")

        # As a proxy git names the whole address; the broker is given what follows the host.
        path = scope["raw_path"].split(b"//" + host, 1)[-1].decode()
        query = scope["query_string"].decode()
        async with httpx.AsyncClient(timeout=None) as client, client.stream(
            scope["method"], self.request["gateway"] + self.hosts[host.decode()] + path + ("?" + query if query else ""),
            headers=[
                *((name, value) for name, value in scope["headers"] if name not in OWN),
                (b"authorization", b"Bearer " + self.request["key"].encode()), (b"accept-encoding", b"identity"),
            ],
            content=None if scope["method"] == "GET" else body(),
        ) as answer:
            await send({"type": "http.response.start", "status": answer.status_code, "headers": [
                (name.lower(), value) for name, value in answer.headers.raw if name.lower() in RETURNED
            ]})
            async for chunk in answer.aiter_raw():
                await send({"type": "http.response.body", "body": chunk, "more_body": True})
            await send({"type": "http.response.body", "body": b""})


def repository_settings(request: dict[str, Any], runner: str) -> None:
    """Have git and gh in this turn's CLI ask the runner for the hosts of the chat's repository connections.

    Their own settings say so, so `git clone`, `git push` and `gh pr create` work for the CLI as they do in a
    terminal. A checkout still names its host, which is how gh knows its repository.
    """
    settings = STATE.with_name("gitconfig")
    # git speaks to its proxy in the clear for an http address, so the runner can pass the request on.
    settings.write_text("[include]\n\tpath = /etc/gitconfig\n" + "".join(
        f'[url "http://{host}/"]\n\tinsteadOf = {origin}/\n[http "http://{host}/"]\n\tproxy = {runner}\n'
        for origin in request.get("git", {}) for host in [origin.partition("://")[2]]
    ))
    os.environ["GIT_CONFIG_SYSTEM"] = str(settings)
    if "github" in request.get("git", {}).values():
        folder = STATE.with_name("gh")
        folder.mkdir(exist_ok=True)
        (folder / "config.yml").write_text(f"http_unix_socket: {STATE.with_name('gh.sock')}\n")
        # gh sends nothing until it has a token; the broker puts the connection's in its place.
        (folder / "hosts.yml").write_text("github.com:\n    oauth_token: the-broker-adds-it\n")
        os.environ["GH_CONFIG_DIR"] = str(folder)


async def run_turn(request: dict[str, Any], relay: str, steering: asyncio.Queue[dict[str, Any]]) -> dict[str, Any]:
    """Run the turn on the CLI's own conversation and return how it ended."""
    # Each of the person's gateway connections is one MCP server, reached through the relay. So are Moyai's own tools.
    servers = {
        connection if connection == "moyai" else f"litellm_{connection[:8]}": f"{relay}/mcp/{connection}"
        for connection in request.get("mcp", ())
    }
    repository_settings(request, relay)
    # One CLI at a time on a computer: until a stopped turn's CLI has exited it holds the conversation, and
    # Codex refuses a second one.
    lock = os.open(STATE.with_name("cli-turn.lock"), os.O_CREAT | os.O_WRONLY)
    try:
        for _ in range(EXIT_WAIT * 2):
            with contextlib.suppress(BlockingIOError):
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            await asyncio.sleep(0.5)
        session = STATE.read_text() if STATE.exists() else None
        return await DRIVERS[request["harness"]](request, servers, session, steering)
    finally:
        os.close(lock)


async def main() -> None:
    import uvicorn

    reader = asyncio.StreamReader(limit=LINE_LIMIT)
    await asyncio.get_running_loop().connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    request = json.loads(await reader.readline())
    relay = McpRelay()
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    # gh sends its requests to a socket, which its settings name.
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.with_name("gh.sock").unlink(missing_ok=True)
    gh = socket.socket(socket.AF_UNIX)
    gh.bind(str(STATE.with_name("gh.sock")))
    # A request the finished CLI left open would otherwise keep the server, and the turn, from ending.
    server = uvicorn.Server(uvicorn.Config(
        Repositories(request, relay), log_level="critical", lifespan="off", timeout_graceful_shutdown=1,
    ))
    serving = asyncio.create_task(server.serve(sockets=[listener, gh]))
    turn = asyncio.create_task(run_turn(request, f"http://127.0.0.1:{listener.getsockname()[1]}", relay.steering))
    worker = asyncio.create_task(relay.deliver(reader))
    try:
        await asyncio.wait({turn, worker}, return_when=asyncio.FIRST_COMPLETED)
        if turn.done():
            done = turn.result()
            emit(type="done", stop_reason="runtime_error" if done.pop("failed") else "end_turn", **done)
        else:
            # Stop: each driver interrupts its CLI the way that CLI supports, then ends.
            turn.cancel()
            await asyncio.wait({turn})
    finally:
        worker.cancel()
        server.should_exit = True
        await serving


if __name__ == "__main__":
    asyncio.run(main())
