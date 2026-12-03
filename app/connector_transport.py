"""Request-local transport policy supplied by the host's durable allowance.

ContextVars propagate through asyncio.to_thread. An expired invocation cannot
start another paginated HTTP request even when cancelling its await did not stop
the worker thread. Existing unbudgeted callers retain their transport settings.
"""

from __future__ import annotations

import time
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any

import httplib2

_DEADLINE: ContextVar[float | None] = ContextVar("connector_transport_deadline", default=None)


@contextmanager
def transport_allowance(seconds: float) -> Iterator[None]:
    deadline = _DEADLINE.get()
    token = _DEADLINE.set(min(deadline, time.monotonic() + seconds) if deadline else time.monotonic() + seconds)
    try:
        yield
    finally:
        _DEADLINE.reset(token)


def remaining_transport_seconds() -> float | None:
    deadline = _DEADLINE.get()
    if deadline is None:
        return None
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("The connector invocation's transport deadline expired.")
    return remaining


def read_retries(default: int) -> int:
    return default if remaining_transport_seconds() is None else 0


class AllowanceHttp(httplib2.Http):
    def request(
        self, uri: str, method: str = "GET", body: Any = None, headers: Any = None,
        redirections: int = 5, connection_type: Any = None,
    ) -> Any:
        deadline = _DEADLINE.get()
        if deadline is None:
            return super().request(uri, method, body, headers, redirections, connection_type)
        read_retries(0)
        sent = False

        class SingleSend(httplib2.HTTPSConnectionWithTimeout):
            def request(self, *args: Any, **kwargs: Any) -> Any:
                nonlocal sent
                read_retries(0)
                if sent:
                    raise ConnectionError("The HTTP transport cannot retry outside its connector allowance.")
                sent = True
                return super().request(*args, **kwargs)

        # httplib2's documented connection_type hook controls its otherwise
        # hidden BadStatusLine/socket retry. Close the invocation-owned previous
        # connection so a reused socket cannot bypass this request's guard.
        self.close()
        self.timeout = min(float(self.timeout or 20), max(0.001, deadline - time.monotonic()))
        return super().request(uri, method, body, headers, 0, SingleSend)
