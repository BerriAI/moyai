"""Runs inside the session computer: one coding-CLI turn through the LiteLLM harness SDK.

One JSON object per line. stdin carries the turn request, then the trusted worker's
responses. stdout carries agent events and the CLI's model and MCP requests. The worker
makes every one of those calls, so no credential enters the computer. This file is copied
into the workspace image and must not import Moyai.
"""

from __future__ import annotations

import asyncio
import base64
import itertools
import json
import socket
import sys
from pathlib import Path
from typing import Any

STATE = Path.home() / ".moyai" / "harness.json"
LINE_LIMIT = 64 * 1024 * 1024
MCP_HEADERS = {b"accept", b"content-type", b"last-event-id", b"mcp-protocol-version", b"mcp-session-id"}


def emit(**message: Any) -> None:
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()


class ModelRelay:
    """A loopback gateway whose upstream is the worker at the other end of stdio."""

    def __init__(self) -> None:
        self.pending: dict[int, asyncio.Queue[dict[str, Any]]] = {}
        self.ids = itertools.count(1)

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
        if scope["path"].startswith("/mcp/"):
            emit(
                type="mcp_request", id=request_id, connection=scope["path"].removeprefix("/mcp/"),
                method=scope["method"], body=body.decode(),
                headers={name.decode(): value.decode() for name, value in scope["headers"] if name in MCP_HEADERS},
            )
        else:
            emit(type="model_request", id=request_id, route=scope["path"].removeprefix("/v1/"), body=json.loads(body))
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
            if replies := self.pending.get(reply["id"]):
                replies.put_nowait(reply)


async def run_turn(request: dict[str, Any], gateway: str) -> None:
    import litellm
    from litellm import Harness, sandbox
    from litellm.harness import Done, OpenCodeOptions, Text, ToolCall, ToolResult

    # Each of the person's gateway connections is one MCP server, reached through the same relay as model calls.
    servers = {f"litellm_{connection[:8]}": f"{gateway}/mcp/{connection}" for connection in request.get("mcp", ())}
    # Run by the SDK, Claude Code and Codex read MCP servers from a system file; OpenCode takes them as an option.
    for path, text in (
        ("/etc/claude-code/managed-mcp.json", json.dumps({
            "mcpServers": {name: {"type": "http", "url": url} for name, url in servers.items()},
        })),
        # Nobody is there to approve a tool call, and Codex refuses one unless its server is approved up front.
        ("/etc/codex/config.toml", "".join(
            f'[mcp_servers.{name}]\nurl = "{url}"\ndefault_tools_approval_mode = "approve"\n'
            for name, url in servers.items()
        )),
    ):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_text(text)
    options: dict[str, Any] = {
        "sandbox": sandbox.local(request["workdir"]), "model": "litellm_proxy/" + request["model"],
        "api_base": gateway, "api_key": "relayed-by-the-moyai-worker",
        "options": OpenCodeOptions(config={
            "mcp": {name: {"type": "remote", "url": url} for name, url in servers.items()},
        }) if request["harness"] == "opencode" else None,
    }
    session = (
        litellm.aagent_resume(STATE.read_bytes(), **options) if STATE.exists()
        else litellm.aagent_session(Harness(request["harness"]), **options)
    )
    async with session:
        async for event in session.astream(request["prompt"]):
            if isinstance(event, Text):
                emit(type="text", delta=event.delta)
            elif isinstance(event, ToolCall):
                emit(type="tool_call", id=event.id, name=event.name, input=dict(event.input))
            elif isinstance(event, ToolResult):
                emit(type="tool_result", id=event.id, output=event.output, failed=event.is_error)
            elif isinstance(event, Done):
                emit(
                    type="done", text=event.result.text, stop_reason=event.stop_reason,
                    input_tokens=event.usage.input_tokens, output_tokens=event.usage.output_tokens,
                    requests=event.usage.calls,
                )
        state = session.state()
    if state.native_session_id:
        STATE.parent.mkdir(parents=True, exist_ok=True)
        STATE.write_bytes(state.dumps())


async def main() -> None:
    import uvicorn

    reader = asyncio.StreamReader(limit=LINE_LIMIT)
    await asyncio.get_running_loop().connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin)
    request = json.loads(await reader.readline())
    relay = ModelRelay()
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    # A request the finished CLI left open would otherwise keep the server, and the turn, from ending.
    server = uvicorn.Server(uvicorn.Config(relay, log_level="critical", lifespan="off", timeout_graceful_shutdown=1))
    serving = asyncio.create_task(server.serve(sockets=[listener]))
    turn = asyncio.create_task(run_turn(request, f"http://127.0.0.1:{listener.getsockname()[1]}"))
    worker = asyncio.create_task(relay.deliver(reader))
    try:
        await asyncio.wait({turn, worker}, return_when=asyncio.FIRST_COMPLETED)
        if not turn.done():
            turn.cancel()
        await turn
    finally:
        worker.cancel()
        server.should_exit = True
        await serving


if __name__ == "__main__":
    asyncio.run(main())
