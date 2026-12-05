"""Stream ownership regressions. Live noVNC/Modal proof is recorded separately."""

import asyncio

from test_images_and_computer import finished_computer

from moyai.computer import DESKTOP_VERSION
from moyai.models import ComputerDesktop, new_id


async def ready_computer(runtime, actor, *, visibility="private"):
    session = await finished_computer(runtime, actor, visibility=visibility)
    async with runtime.database.sessions.begin() as db:
        db.add(ComputerDesktop(
            session_id=session.id, workspace_id="scoped-computer", version=DESKTOP_VERSION,
            control_client="", control_epoch=new_id(),
        ))
    return session


class Socket:
    def __init__(self):
        self.received = asyncio.Queue()
        self.sent = []

    async def receive(self):
        return await self.received.get()

    async def send_bytes(self, value):
        self.sent.append(value)


class Remote:
    def __init__(self):
        self.received = asyncio.Queue()
        self.sent = []

    async def send(self, value):
        self.sent.append(value)

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await self.received.get()


async def wait_until(predicate):
    async with asyncio.timeout(2):
        while not predicate():
            await asyncio.sleep(.005)
