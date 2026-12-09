"""Real TCP/PG lifecycle regressions; synthetic gateway, not live-model E2E."""

from __future__ import annotations

import asyncio
import json
import os
import time
from contextlib import asynccontextmanager
from dataclasses import replace

import httpx2 as httpx
import pytest
import test_product_inference as fixtures
from cryptography.fernet import InvalidToken
from fastapi import FastAPI
from sqlalchemy import update
from test_inference_usage import payload

from moyai.contracts import Grant
from moyai.inference_usage import INFERENCE_ACTIVITY, InferenceActivity, UsageCapture
from moyai.models import Session
from moyai.product_inference import InferenceAdmissionError
from moyai.product_inference_routes import broker_request, product_inference_routes, turn_key

pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable local PostgreSQL required.")
admitted_product = fixtures.admitted_product
inference = fixtures.inference


class WireGateway:
    def __init__(self):
        self.connections = 0
        self.closed = 0
        self.requests = []
        self.writers = set()
        self.tasks = set()
        self.hold_body = asyncio.Event()
        self.hold_body.set()

    async def handle(self, reader, writer):
        self.connections += 1
        connection = self.connections
        self.writers.add(writer)
        task = asyncio.current_task()
        self.tasks.add(task)
        try:
            while True:
                head = await reader.readuntil(b"\r\n\r\n")
                headers = dict(
                    line.decode().lower().split(": ", 1)
                    for line in head.split(b"\r\n")[1:] if b":" in line
                )
                body = await reader.readexactly(int(headers["content-length"]))
                self.requests.append((connection, headers, json.loads(body)))
                result = json.dumps(payload(identifier=f"response-{len(self.requests)}")).encode()
                writer.write(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                    b"Set-Cookie: upstream-session=must-not-cross-requests; Path=/\r\n"
                    + f"Content-Length: {len(result)}\r\n\r\n".encode()
                )
                await writer.drain()
                await self.hold_body.wait()
                writer.write(result)
                await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            self.closed += 1
            self.writers.discard(writer)
            self.tasks.discard(task)
            writer.close()
            await writer.wait_closed()


@asynccontextmanager
async def gateway(ctx):
    wire = WireGateway()
    server = await asyncio.start_server(wire.handle, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    ctx.service.settings.litellm_api_base = f"http://127.0.0.1:{port}/v1"
    try:
        yield wire
    finally:
        server.close()
        wire.hold_body.set()
        tasks = tuple(wire.tasks)
        for writer in tuple(wire.writers):
            writer.close()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        await server.wait_closed()


async def opened(ctx, logical, *, attempt=1):
    activity = InferenceActivity(
        ctx.product.database, ctx.scope, f"{logical}/{attempt}", logical_identity=logical,
    )
    client = ctx.service.upstream_client()
    token = INFERENCE_ACTIVITY.set(activity)
    try:
        response = await client.send(client.build_request(
            "POST", ctx.service.settings.litellm_api_base + "/responses",
            headers={"authorization": "Bearer " + ctx.service.settings.litellm_api_key},
            json={"model": "test", "input": logical},
        ), stream=True)
        return client, response, activity
    except BaseException:
        await client.aclose()
        raise
    finally:
        INFERENCE_ACTIVITY.reset(token)


async def signed_call(ctx, client, logical):
    original = httpx.Request(
        "POST", ctx.service.settings.litellm_api_base + "/responses", json={"model": "test", "input": logical},
    )
    activity = InferenceActivity(
        ctx.product.database, ctx.scope, logical + "/1", requests=1, logical_identity=logical,
    )
    signed = broker_request(ctx.service, original, UsageCapture(activity, "a" * 64, original))
    return await asyncio.wait_for(
        client.post(str(signed.url), headers=signed.headers, content=signed.content), 5,
    )


async def test_broker_reuses_socket_without_cookies_or_cached_credentials(inference):
    ctx = inference
    app = FastAPI()
    app.include_router(product_inference_routes(ctx.service))
    owner = ctx.service.upstream
    async with gateway(ctx) as wire, httpx.AsyncClient(transport=httpx.ASGITransport(app=app)) as caller:
        for index in range(3):
            ctx.service.settings.litellm_api_key = f"synthetic-key-{index}"
            response = await signed_call(ctx, caller, f"pooled-{index}")
            assert response.status_code == 200
            assert INFERENCE_ACTIVITY.get() is None
            assert not ctx.service.active and ctx.service.slots.active == 0
        assert wire.connections == 1 and wire.closed == 0
        assert [headers["authorization"] for _, headers, _ in wire.requests] == [
            f"bearer synthetic-key-{index}" for index in range(3)
        ]
        assert all("cookie" not in headers for _, headers, _ in wire.requests)
        rows = await fixtures.requests(ctx)
        assert len(rows) == 3 and len({row.key_hash for row in rows}) == 3
        assert all(row.status == "completed" for row in rows)
        recovered = await signed_call(ctx, caller, "pooled-2")
        assert recovered.status_code == 200 and recovered.content == response.content
        assert len(wire.requests) == 3
        await ctx.service.close()
        assert owner.closed and ctx.service.upstream is None
        with pytest.raises(InferenceAdmissionError, match="not running"):
            ctx.service.upstream_client()
        assert (await signed_call(ctx, caller, "during-shutdown")).status_code == 409
        await ctx.service.start(recovery=False)
        assert ctx.service.upstream is not owner
        assert (await signed_call(ctx, caller, "after-restart")).status_code == 200
        assert wire.connections == 2


async def test_closing_one_stream_and_client_keeps_other_stream_and_pool_alive(inference):
    ctx = inference
    async with gateway(ctx) as wire:
        wire.hold_body.clear()
        first, second = await asyncio.gather(opened(ctx, "first"), opened(ctx, "second"))
        first_client, first_response, first_activity = first
        second_client, second_response, second_activity = second
        assert first_activity.latest is not second_activity.latest
        assert ctx.service.slots.active == 2 and wire.connections == 2
        await first_response.aclose()
        await first_client.aclose()
        assert ctx.service.slots.active == 1 and not ctx.service.upstream.closed
        assert not second_response.is_closed
        wire.hold_body.set()
        assert json.loads(await second_response.aread())["status"] == "completed"
        await second_response.aclose()
        await second_client.aclose()
        third_client, third_response, _ = await opened(ctx, "third")
        await third_response.aread()
        await third_response.aclose()
        await third_client.aclose()
        assert wire.connections == 2  # Third request reuses the surviving socket.
        rows = await fixtures.requests(ctx)
        assert [row.status for row in rows] == ["unknown", "completed", "completed"]
        assert ctx.service.slots.active == 0 and INFERENCE_ACTIVITY.get() is None


async def test_pool_is_bounded_even_without_product_slot_limit(inference):
    ctx = inference
    # Keep real admission unlimited while exercising a deliberately tiny pool.
    await ctx.service.close()
    ctx.service.settings.max_concurrent_model_requests = 0
    await ctx.service.start(recovery=False)
    from moyai.product_inference_transport import BrokerUpstream
    await ctx.service.upstream.aclose()
    ctx.service.upstream = BrokerUpstream(2)
    async with gateway(ctx) as wire:
        wire.hold_body.clear()
        first, second = await asyncio.gather(opened(ctx, "bounded-1"), opened(ctx, "bounded-2"))
        ctx.product.database.settings.model_timeout_seconds = 0.1
        with pytest.raises(httpx.PoolTimeout):
            await opened(ctx, "pool-wait")
        assert wire.connections == len(wire.requests) == 2
        rows = await fixtures.requests(ctx)
        assert rows[-1].status == "not_dispatched"
        wire.hold_body.set()
        for client, response, _ in (first, second):
            await response.aread()
            await response.aclose()
            await client.aclose()
        assert ctx.service.slots.active == 0
        ctx.product.database.settings.model_timeout_seconds = 5
        retry_client, retry_response, _ = await opened(ctx, "pool-wait", attempt=2)
        await retry_response.aread()
        await retry_response.aclose()
        await retry_client.aclose()
        assert wire.connections == 2


async def test_shutdown_cancels_and_settles_response_before_pool_and_slots_close(inference):
    ctx = inference
    entered = asyncio.Event()
    owner = ctx.service.upstream
    async with gateway(ctx) as wire:
        wire.hold_body.clear()

        async def active():
            client, response, _ = await opened(ctx, "shutdown")
            try:
                entered.set()
                await response.aread()
            finally:
                await response.aclose()
                await client.aclose()
                assert not owner.closed and ctx.service.slots is not None

        task = asyncio.create_task(active())
        await asyncio.wait_for(entered.wait(), 5)
        await ctx.service.close()
        assert task.cancelled() and owner.closed
        assert ctx.service.slots is None and not ctx.service.active
        assert (await fixtures.requests(ctx))[0].status == "unknown"
        await ctx.service.close()


async def test_broker_finishes_admitted_response_after_consumer_disconnect(inference):
    ctx = inference
    app = FastAPI()
    app.include_router(product_inference_routes(ctx.service))
    async with gateway(ctx) as wire, httpx.AsyncClient(transport=httpx.ASGITransport(app=app)) as caller:
        wire.hold_body.clear()
        consumer = asyncio.create_task(signed_call(ctx, caller, "lost-consumer"))
        async with asyncio.timeout(10):
            while not wire.requests:
                await asyncio.sleep(0.01)
        consumer.cancel()
        with pytest.raises(asyncio.CancelledError):
            await consumer
        # The caller owns its queue, not the already-admitted provider operation.
        assert ctx.service.responses
        wire.hold_body.set()
        async with asyncio.timeout(10):
            while ctx.service.responses:
                await asyncio.sleep(0.01)
        row, = await fixtures.requests(ctx)
        assert row.status == "completed" and row.result_object
        recovered = await signed_call(ctx, caller, "lost-consumer")
        assert recovered.status_code == 200 and recovered.json()["status"] == "completed"
        assert len(wire.requests) == 1 and ctx.service.slots.active == 0


@asynccontextmanager
async def coding_cli(ctx):
    """A coding CLI in the session computer: it has the broker's address and its turn's key, and nothing else."""
    app = FastAPI()
    app.include_router(product_inference_routes(ctx.service))
    key = turn_key(ctx.service, ctx.scope, "cli-turn/1", "cli-turn")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="https://moyai.test/broker/native/v1",
        headers={"authorization": "Bearer " + key}, timeout=5,
    ) as cli:
        cli.key = key
        yield cli


async def test_cli_request_with_its_turns_key_is_admitted_accounted_and_sent_on_with_the_gateways_key(inference):
    ctx = inference
    security = ctx.product.database.security
    async with gateway(ctx) as wire, coding_cli(ctx) as cli:
        # The key is encrypted with a key of its own, and carries the turn without any connector's credential.
        with pytest.raises(InvalidToken):
            security.unseal(cli.key)
        connected = replace(ctx.scope, grants=[Grant("github", "github", 1, security.seal("connector-token"))])
        held = json.loads(security.turn_keys.decrypt(turn_key(ctx.service, connected, "cli-turn/1", "cli-turn").encode()))
        assert held["turn"]["turn_id"] == ctx.scope.turn_id
        assert [grant["credential"] for grant in held["turn"]["grants"]] == [""]
        for _ in range(2):
            response = await cli.post("/responses", json={"model": "the-clis-own-name", "input": "List."})
            assert response.status_code == 200 and response.json()["status"] == "completed"
        # The gateway's key and the turn's model, whatever the CLI named. A CLI's request is never a repeat of
        # an earlier one, so the same words twice are two requests.
        assert [(headers["authorization"], body) for _, headers, body in wire.requests] == [
            ("bearer synthetic-inference-key", {"model": "test", "input": "List."}),
        ] * 2
        rows = await fixtures.requests(ctx)
        assert [(row.turn_id, row.status, row.model) for row in rows] == [(ctx.scope.turn_id, "completed", "test")] * 2
        assert await ctx.service.requests(ctx.scope.turn_id) == 2
        assert ctx.service.slots.active == 0


async def test_turns_key_admits_nothing_once_it_is_changed_or_old_or_the_turn_is_over_or_at_its_limit(inference):
    ctx = inference
    security = ctx.product.database.security
    ctx.service.settings.max_agent_iterations = 1
    async with gateway(ctx) as wire, coding_cli(ctx) as cli:
        words = security.turn_keys.decrypt(cli.key.encode())
        old = security.turn_keys.encrypt_at_time(
            words, int(time.time()) - ctx.product.database.settings.computer_lifetime - 5,
        ).decode()
        # The key's own words encrypted the way a person's saved text is, a key whose turn's computer can no
        # longer be running, and a changed one.
        for key in (security.seal(words), old, cli.key[:-8] + "AAAAAAAA", ""):
            refused = await cli.post("/responses", json={"model": "test"}, headers={"authorization": "Bearer " + key})
            assert refused.status_code == 403 and refused.headers["x-moyai-inference-denied"] == "1"
        assert (await cli.post("/responses", content=b"[1]")).status_code == 403
        assert not wire.requests and not await fixtures.requests(ctx)

        answered = [await cli.post("/responses", json={"model": "test", "input": str(index)}) for index in range(4)]
        # The turn's own limit, counted where the built-in agent's requests are. A CLI is told why in a reply it
        # does not try again: it retries a 409 for minutes.
        assert [response.status_code for response in answered] == [200, 200, 200, 403]
        assert answered[3].headers["x-moyai-inference-denied"] == "1" and len(wire.requests) == 3
        assert answered[3].json() == {"type": "error", "error": {
            "type": "permission_error", "message": "This turn reached its product model request limit.",
        }}

        ctx.service.settings.max_agent_iterations = 0
        async with ctx.product.database.sessions.begin() as db:
            await db.execute(update(Session).where(Session.id == ctx.session.id).values(status="stopped"))
        stopped = await cli.post("/responses", json={"model": "test"})
        assert stopped.status_code == 403 and "stopped" in stopped.json()["error"]["message"]
        assert len(wire.requests) == 3 and ctx.service.slots.active == 0


@asynccontextmanager
async def streaming_model(ctx, answer):
    """A model at the gateway's address that writes its answer the way `answer` does."""
    async def model(reader, writer):
        head = await reader.readuntil(b"\r\n\r\n")
        await reader.readexactly(int(head.lower().split(b"content-length: ")[1].split(b"\r\n")[0]))
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n")

        async def write(data: bytes) -> None:
            writer.write(b"%x\r\n%s\r\n" % (len(data), data))
            await writer.drain()

        try:
            await answer(write, reader)
        except ConnectionError:
            pass
        writer.close()

    server = await asyncio.start_server(model, "127.0.0.1", 0)
    ctx.service.settings.litellm_api_base = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}/v1"
    try:
        yield
    finally:
        server.close()
        await server.wait_closed()


async def test_cli_request_ends_at_the_gateway_once_the_cli_stops_reading(inference):
    ctx = inference
    asked, more, hung_up = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def answer(write, reader):
        await write(b"data: one\n\n")
        asked.set()
        await more.wait()
        try:
            await write(b"data: two\n\n")
            # The model has more to write, and is paid for it; the broker hangs up instead of reading on.
            await reader.read()
        finally:
            hung_up.set()

    async with streaming_model(ctx, answer), coding_cli(ctx) as cli:
        reading = asyncio.create_task(cli.post("/responses", json={"model": "test", "stream": True}))
        await asyncio.wait_for(asked.wait(), 5)
        # Stop ends the CLI in the middle of an answer.
        reading.cancel()
        with pytest.raises(asyncio.CancelledError):
            await reading
        more.set()
        await asyncio.wait_for(hung_up.wait(), 5)
        async with asyncio.timeout(5):
            while ctx.service.responses:
                await asyncio.sleep(0.01)
    row, = await fixtures.requests(ctx)
    assert row.status == "unknown" and not row.result_object
    assert ctx.service.slots.active == 0


async def test_cli_answer_may_take_longer_than_the_model_limit_but_the_models_silence_may_not(inference):
    ctx = inference
    ctx.product.database.settings.model_timeout_seconds = 1

    async def long(write, reader):
        for index in range(8):
            await write(b"data: %d\n\n" % index)
            await asyncio.sleep(0.25)
        await write(b"")

    async def silent(write, reader):
        await write(b"data: 0\n\n")
        await reader.read()

    async with streaming_model(ctx, long), coding_cli(ctx) as cli:
        answer = await cli.post("/responses", json={"model": "test", "stream": True})
        assert answer.text == "".join(f"data: {index}\n\n" for index in range(8))
    async with streaming_model(ctx, silent), coding_cli(ctx) as cli:
        with pytest.raises(RuntimeError, match="interrupted"):
            await cli.post("/responses", json={"model": "test", "stream": True})
    assert ctx.service.slots.active == 0


async def test_cli_is_told_no_reason_the_broker_did_not_write(inference, monkeypatch):
    ctx = inference

    async def unreadable(scope):
        raise PermissionError(13, "Permission denied", "/run/secrets/database")

    monkeypatch.setattr(ctx.service.database, "authorize_scope", unreadable)
    async with gateway(ctx) as wire, coding_cli(ctx) as cli:
        refused = await cli.post("/responses", json={"model": "test"})
    assert refused.status_code == 403 and refused.json()["error"]["message"] == "This turn can make no model request."
    assert not wire.requests


async def test_cli_request_cut_off_by_shutdown_is_refused_in_a_reply_the_cli_does_not_try_again(inference, monkeypatch):
    ctx = inference
    async with gateway(ctx) as wire, coding_cli(ctx) as cli:
        await ctx.service.close()
        late = await cli.post("/responses", json={"model": "test"})
        # Shutdown can also cancel a request before it has begun.
        track = ctx.service.track_response
        monkeypatch.setattr(ctx.service, "track_response", lambda task: (task.cancel(), track(task))[1])
        early = await cli.post("/responses", json={"model": "test"})
        worker = await signed_call(ctx, cli, "cut-off")

    assert [(reply.status_code, reply.json()["error"]["type"]) for reply in (late, early)] == [(403, "permission_error")] * 2
    assert early.json()["error"]["message"] == "Product inference admission is not running."
    # A worker's request keeps the reply its own client acts on.
    assert (worker.status_code, worker.content) == (409, b"")
    assert not wire.requests and not await fixtures.requests(ctx)
