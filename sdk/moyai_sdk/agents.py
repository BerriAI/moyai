"""OpenAI Agents SDK style front: Agent, Runner, RunConfig and the result types."""

from __future__ import annotations

import asyncio
import os
from collections.abc import AsyncIterator
from dataclasses import dataclass, field, replace
from functools import cached_property
from typing import Any, Literal

from . import engine
from .errors import UserError
from .router import Router
from .types import (
    AUTO,
    AssistantMessage,
    ContentBlock,
    Message,
    ResultMessage,
    RunOptions,
    SystemMessage,
    TextBlock,
    ThinkingBlock,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
)


@dataclass
class Agent:
    """A coding agent. model="auto" lets the router pick the harness and model for each task."""

    name: str = "Agent"
    instructions: str | None = None
    model: str = AUTO
    state: str | os.PathLike[str] | None = None  # router file; default ~/.moyai/sdk/router.json

    @cached_property
    def router(self) -> Router:
        """The low-level engine: pick, record, stats and the table of past results."""
        return engine.open_router(self.state)


@dataclass
class RunConfig(RunOptions):
    """Settings for one run. As in the OpenAI Agents SDK, a model set here overrides the agent's."""

    model: str | None = None


@dataclass
class MessageOutputItem:
    agent: Agent
    raw_item: TextBlock
    type: Literal["message_output_item"] = "message_output_item"


@dataclass
class ReasoningItem:
    agent: Agent
    raw_item: ThinkingBlock
    type: Literal["reasoning_item"] = "reasoning_item"


@dataclass
class ToolCallItem:
    agent: Agent
    raw_item: ToolUseBlock
    type: Literal["tool_call_item"] = "tool_call_item"


@dataclass
class ToolCallOutputItem:
    agent: Agent
    raw_item: ToolResultBlock
    output: Any = None
    type: Literal["tool_call_output_item"] = "tool_call_output_item"


RunItem = MessageOutputItem | ReasoningItem | ToolCallItem | ToolCallOutputItem
RunItemEventName = Literal["message_output_created", "reasoning_item_created", "tool_called", "tool_output"]


@dataclass
class RawResponsesStreamEvent:
    """A message exactly as the engine produced it, including the init SystemMessage and the ResultMessage."""

    data: Message
    type: Literal["raw_response_event"] = "raw_response_event"


@dataclass
class RunItemStreamEvent:
    name: RunItemEventName
    item: RunItem
    type: Literal["run_item_stream_event"] = "run_item_stream_event"


@dataclass
class AgentUpdatedStreamEvent:
    new_agent: Agent
    type: Literal["agent_updated_stream_event"] = "agent_updated_stream_event"


StreamEvent = RawResponsesStreamEvent | RunItemStreamEvent | AgentUpdatedStreamEvent


def _item(agent: Agent, block: ContentBlock) -> RunItemStreamEvent:
    if isinstance(block, TextBlock):
        return RunItemStreamEvent("message_output_created", MessageOutputItem(agent, block))
    if isinstance(block, ThinkingBlock):
        return RunItemStreamEvent("reasoning_item_created", ReasoningItem(agent, block))
    if isinstance(block, ToolUseBlock):
        return RunItemStreamEvent("tool_called", ToolCallItem(agent, block))
    return RunItemStreamEvent("tool_output", ToolCallOutputItem(agent, block, block.content))


@dataclass
class RunResult:
    """What a run produced. input, new_items, raw_responses, final_output and last_agent are the OpenAI fields;
    the properties below them say what the router picked."""

    input: str
    last_agent: Agent
    new_items: list[RunItem] = field(default_factory=list)
    raw_responses: list[Message] = field(default_factory=list)
    final_output: str | None = None

    @property
    def result_message(self) -> ResultMessage:
        last = self.raw_responses[-1] if self.raw_responses else None
        if not isinstance(last, ResultMessage):
            raise UserError("The run has not finished. Consume `result.stream_events()` first.")
        return last

    @property
    def harness(self) -> str:
        return self.result_message.harness

    @property
    def model(self) -> str:
        return self.result_message.model

    @property
    def setup(self) -> str:
        return self.result_message.setup

    @property
    def reason(self) -> str:
        return self.result_message.reason

    @property
    def total_cost_usd(self) -> float | None:
        return self.result_message.total_cost_usd

    @property
    def passed(self) -> bool | None:
        """True or False once verify ran or mark() was called, else None."""
        return self.result_message.passed

    def mark(self, *, passed: bool) -> None:
        """Tell the router how an unverified run turned out."""
        self.result_message.mark(passed=passed)

    def _add(self, message: Message) -> list[StreamEvent]:
        self.raw_responses.append(message)
        events: list[StreamEvent] = [RawResponsesStreamEvent(message)]
        if isinstance(message, SystemMessage) and message.subtype == "init":
            events.append(AgentUpdatedStreamEvent(self.last_agent))
        elif isinstance(message, ResultMessage):
            self.final_output = message.result
        elif isinstance(message, (AssistantMessage, UserMessage)) and not isinstance(message.content, str):
            items = [_item(self.last_agent, block) for block in message.content]
            self.new_items.extend(event.item for event in items)
            events.extend(items)
        return events


@dataclass
class RunResultStreaming(RunResult):
    is_complete: bool = False
    _messages: AsyncIterator[Message] | None = field(default=None, repr=False)

    async def stream_events(self) -> AsyncIterator[StreamEvent]:
        """Events as the run produces them. The result fields are final once this is exhausted."""
        if self._messages is None or self.is_complete:
            return
        async for message in self._messages:
            for event in self._add(message):
                yield event
        self.is_complete = True


class Runner:
    @classmethod
    async def run(
        cls,
        starting_agent: Agent,
        input: str,
        *,
        max_turns: int | None = None,
        run_config: RunConfig | None = None,
    ) -> RunResult:
        result = RunResult(input, starting_agent)
        async for message in _messages(starting_agent, input, max_turns, run_config):
            result._add(message)
        return result

    @classmethod
    def run_sync(
        cls,
        starting_agent: Agent,
        input: str,
        *,
        max_turns: int | None = None,
        run_config: RunConfig | None = None,
    ) -> RunResult:
        """run() for code with no event loop. Inside a running loop, await Runner.run instead."""
        return asyncio.run(cls.run(starting_agent, input, max_turns=max_turns, run_config=run_config))

    @classmethod
    def run_streamed(
        cls,
        starting_agent: Agent,
        input: str,
        *,
        max_turns: int | None = None,
        run_config: RunConfig | None = None,
    ) -> RunResultStreaming:
        messages = _messages(starting_agent, input, max_turns, run_config)
        return RunResultStreaming(input, starting_agent, _messages=messages)


def _messages(agent: Agent, prompt: str, max_turns: int | None, run_config: RunConfig | None) -> AsyncIterator[Message]:
    config = run_config or RunConfig()
    options = replace(
        config,
        model=config.model or agent.model,
        max_turns=config.max_turns if max_turns is None else max_turns,
    )
    return engine.run(prompt, options, agent.router, agent.instructions)
