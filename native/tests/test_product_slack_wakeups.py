"""Slack delivery consumes commit hints without weakening its durable fallback."""

import asyncio
import time
from types import SimpleNamespace

import pytest
from test_dispatch_capacity import postgres_database as database_fixture

from moyai.product_slack import ProductSlack

postgres_database = database_fixture


async def test_hint_during_pump_is_retained_and_bursts_are_paced(monkeypatch):
    import moyai.product_slack as slack_module

    monkeypatch.setattr(slack_module, "DELIVERY_POLL_SECONDS", 30)
    monkeypatch.setattr(slack_module, "MIN_DELIVERY_INTERVAL", .05)
    starts = []
    twice = asyncio.Event()
    slack = SimpleNamespace(delivery_wakeup=asyncio.Event(), stopping=asyncio.Event())

    async def pump():
        starts.append(time.monotonic())
        slack.delivery_wakeup.set()  # Arrives while reading/sending, before wait.
        if len(starts) == 2:
            twice.set()

    slack.pump = pump
    task = asyncio.create_task(ProductSlack.watch(slack))
    try:
        await asyncio.wait_for(twice.wait(), 1)
        assert starts[1] - starts[0] >= .05
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


@pytest.mark.parametrize("first_fails", [False, True])
async def test_slack_watcher_keeps_polling_without_notifications(monkeypatch, first_fails):
    import moyai.product_slack as slack_module

    monkeypatch.setattr(slack_module, "DELIVERY_POLL_SECONDS", .02)
    monkeypatch.setattr(slack_module, "MIN_DELIVERY_INTERVAL", .01)
    completed = asyncio.Event()
    attempts = []

    async def pump():
        attempts.append(1)
        if len(attempts) == 1 and first_fails:
            raise OSError("Temporary store outage")
        if len(attempts) == 2:
            completed.set()

    slack = SimpleNamespace(delivery_wakeup=asyncio.Event(), stopping=asyncio.Event(), pump=pump)
    task = asyncio.create_task(ProductSlack.watch(slack))
    try:
        await asyncio.wait_for(completed.wait(), 1)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


async def test_planned_stop_interrupts_idle_wait_without_another_pump(monkeypatch):
    import moyai.product_slack as slack_module

    monkeypatch.setattr(slack_module, "DELIVERY_POLL_SECONDS", 30)
    monkeypatch.setattr(slack_module, "MIN_DELIVERY_INTERVAL", 1)
    entered = asyncio.Event()
    calls = []

    async def pump():
        calls.append(True)
        entered.set()

    slack = SimpleNamespace(delivery_wakeup=asyncio.Event(), stopping=asyncio.Event(), pump=pump)
    task = asyncio.create_task(ProductSlack.watch(slack))
    await entered.wait()
    slack.stopping.set()
    await asyncio.wait_for(task, .2)
    assert calls == [True]
