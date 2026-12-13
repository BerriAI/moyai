"""The Harness interface: one coding agent CLI the SDK can launch."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
from abc import ABC, abstractmethod
from collections.abc import AsyncIterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from ..errors import CLINotFoundError, ProcessError
from ..router.models import Setup
from ..types import AssistantMessage, RunOptions, UserMessage

STDERR_TAIL = 2000
MODEL_ID = "model_id"  # Setup.meta key holding the exact id to pass the harness
LINE_LIMIT = 16 * 1024 * 1024  # one JSON event can carry a whole file


@dataclass(frozen=True)
class HarnessTask:
    """One launch: what to do, with which setup, under which options."""

    prompt: str
    setup: Setup
    model_id: str
    options: RunOptions
    system_prompt: str | None = None

    @property
    def cwd(self) -> str:
        return os.fspath(self.options.cwd or os.getcwd())


@dataclass
class HarnessResult:
    """How a harness run ended. The engine turns it into the ResultMessage."""

    result: str | None
    session_id: str = ""
    is_error: bool = False
    subtype: str = "success"
    num_turns: int = 1
    duration_api_ms: int = 0
    stop_reason: str | None = None
    usage: dict[str, Any] | None = None
    total_cost_usd: float | None = None
    model: str | None = None  # the model the harness says it ran, when it reports one


HarnessEvent = AssistantMessage | UserMessage | HarnessResult


class Harness(ABC):
    """Subclass to add a harness: set name, say when it can run, and yield messages then one HarnessResult."""

    name: str
    setups: Sequence[Setup] = ()  # setups to add to the router when it has none for this harness

    @abstractmethod
    def unavailable_reason(self) -> str | None:
        """None when the harness can run here, else one sentence saying what is missing and how to fix it."""

    @abstractmethod
    def run(self, task: HarnessTask) -> AsyncIterator[HarnessEvent]:
        """Run the task, yielding messages as they happen and a HarnessResult last."""

    def available(self) -> bool:
        return self.unavailable_reason() is None

    def model_id(self, setup: Setup) -> str | None:
        """What to pass the harness for this setup's model; None when this harness cannot run it."""
        return setup.meta.get(MODEL_ID) or setup.model


class CLIHarness(Harness):
    """A harness that is a command-line binary authenticated by an environment variable."""

    binary: str
    api_key_env: str
    install_hint: str
    models: Mapping[str, str]  # leaderboard model name -> the id the CLI takes

    def __init__(self, cli_path: str | None = None) -> None:
        self.cli_path = cli_path

    def _executable(self) -> str | None:
        return self.cli_path or shutil.which(self.binary)

    def _has_credentials(self) -> bool:
        return bool(os.environ.get(self.api_key_env))

    def unavailable_reason(self) -> str | None:
        if self._executable() is None:
            return f"the `{self.binary}` binary is not on PATH; install it with `{self.install_hint}`"
        if not self._has_credentials():
            return f"{self.api_key_env} is not set; export it or log in with `{self.binary}`"
        return None

    def model_id(self, setup: Setup) -> str | None:
        return setup.meta.get(MODEL_ID) or self.models.get(setup.model or "")

    async def _json_lines(self, args: Sequence[str], task: HarnessTask) -> AsyncIterator[dict[str, Any]]:
        """Run the binary and yield each JSON object it prints; raise ProcessError when it exits non-zero."""
        executable = self._executable()
        if executable is None:
            raise CLINotFoundError(f"{self.name} cannot run: {self.unavailable_reason()}.")
        process = await asyncio.create_subprocess_exec(
            executable,
            *args,
            cwd=task.cwd,
            env={**os.environ, **task.options.env},
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=LINE_LIMIT,
        )
        assert process.stdout is not None and process.stderr is not None
        stderr = asyncio.ensure_future(process.stderr.read())
        try:
            async for line in process.stdout:
                event = _json_object(line)
                if event is not None:
                    yield event
            exit_code = await process.wait()
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
            errors = (await stderr).decode(errors="replace")[-STDERR_TAIL:]
        if exit_code != 0:
            raise ProcessError(f"{self.name} exited with code {exit_code}: {errors.strip()}", exit_code, errors)


def _json_object(line: bytes) -> dict[str, Any] | None:
    try:
        value = json.loads(line)
    except ValueError:
        return None
    return value if isinstance(value, dict) else None
