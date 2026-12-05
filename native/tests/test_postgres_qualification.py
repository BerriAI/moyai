"""Opt-in qualification against an isolated local PostgreSQL server."""

import asyncio
import itertools
import json

import httpx
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from moyai.api import create_app
from moyai.models import Delivery, new_id
from moyai.slack import deliver_one


async def qualify_pool_wait(runtime, session_id, turn_id, monkeypatch):
    """Exercise Slack and health through a real exhausted PostgreSQL pool."""
    async with runtime.database.sessions.begin() as db:
        delivery = Delivery(
            id=new_id(), identity="pool-proof", session_id=session_id, turn_id=turn_id,
            destination=json.dumps({"channel": "CTEST", "thread_ts": "123.456"}),
            content=runtime.security.seal("Pool proof."),
        )
        db.add(delivery)
    engine = create_async_engine(runtime.settings.sqlalchemy_url, pool_size=1, max_overflow=0)
    ticks = []
    sent = []

    async def heartbeat():
        while True:
            ticks.append(asyncio.get_running_loop().time())
            await asyncio.sleep(0.02)

    async def transport(request):
        sent.append(request.url.path)
        return httpx.Response(200, json={"ok": True, "ts": "123.999"})

    try:
        with monkeypatch.context() as patch:
            patch.setattr(runtime.database, "sessions", async_sessionmaker(engine, expire_on_commit=False))
            async with (
                httpx.AsyncClient(
                    transport=httpx.MockTransport(transport), base_url="https://slack.test/"
                ) as slack,
                httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=create_app(runtime, run_dispatcher=False)),
                    base_url="http://test",
                ) as web,
            ):
                # Build FastAPI's lazy route/middleware stack before measuring
                # pool contention; cold application setup is synchronous work.
                assert (await web.get("/health")).status_code == 200
                async with engine.connect() as held:
                    started = asyncio.get_running_loop().time()
                    pulse = asyncio.create_task(heartbeat())
                    sending = asyncio.create_task(deliver_one(runtime, slack, delivery))
                    health = asyncio.create_task(web.get("/health"))
                    try:
                        await asyncio.sleep(0.65)
                        assert not sending.done() and not health.done() and sent == []
                    finally:
                        await held.close()
                        pulse.cancel()
                        await asyncio.gather(pulse, return_exceptions=True)
                    response = await asyncio.wait_for(health, 5)
                    await asyncio.wait_for(sending, 5)
                assert response.status_code == 200
                assert asyncio.get_running_loop().time() - started >= 0.65
        assert len(ticks) >= 10
        assert max(b - a for a, b in itertools.pairwise(ticks)) < 0.3
        assert sent == ["/chat.postMessage"]
    finally:
        await engine.dispose()
