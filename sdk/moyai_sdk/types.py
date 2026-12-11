"""Options and message types. Names and fields follow the Claude Agent SDK; routing fields are the addition."""

from __future__ import annotations

import os
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from enum import Enum
from typing import TYPE_CHECKING, Any, Literal

from .errors import UserError, unknown_name

if TYPE_CHECKING:
    from .harnesses.base import Harness

AUTO = "auto"
PermissionMode = Literal["default", "acceptEdits", "plan", "bypassPermissions"]


class Prefer(Enum):
    """What a pick optimises: QUALITY weighs cost lightly, COST weighs it heavily."""

    QUALITY = "quality"
    COST = "cost"

    @classmethod
    def parse(cls, value: Prefer | str) -> Prefer:
        if isinstance(value, Prefer):
            return value
        try:
            return cls(value.strip().lower())
        except ValueError:
            raise unknown_name("prefer value", value, [member.value for member in cls]) from None


@dataclass
class TextBlock:
    text: str


@dataclass
class ThinkingBlock:
    thinking: str
    signature: str = ""


@dataclass
class ToolUseBlock:
    id: str
    name: str
    input: dict[str, Any]


@dataclass
class ToolResultBlock:
    tool_use_id: str
    content: str | list[dict[str, Any]] | None = None
    is_error: bool | None = None


ContentBlock = TextBlock | ThinkingBlock | ToolUseBlock | ToolResultBlock


@dataclass
class UserMessage:
    content: str | list[ContentBlock]
    parent_tool_use_id: str | None = None


@dataclass
class AssistantMessage:
    content: list[ContentBlock]
    model: str
    parent_tool_use_id: str | None = None
    usage: dict[str, Any] | None = None
    session_id: str | None = None


@dataclass
class SystemMessage:
    """subtype "init" opens every run; its data names the picked harness, model, setup and reason."""

    subtype: str
    data: dict[str, Any]


@dataclass
class ResultMessage:
    """Last message of a run. Claude Agent SDK fields first, then what the router picked and whether it passed."""

    subtype: str
    duration_ms: int
    duration_api_ms: int
    is_error: bool
    num_turns: int
    session_id: str
    stop_reason: str | None = None
    total_cost_usd: float | None = None
    usage: dict[str, Any] | None = None
    result: str | None = None
    harness: str = ""
    model: str = ""
    effort: str | None = None
    setup: str = ""
    reason: str = ""
    passed: bool | None = None  # None until verify ran or mark() was called
    _record: Callable[[bool], None] | None = field(default=None, repr=False, compare=False)

    def mark(self, *, passed: bool) -> None:
        """Tell the router how an unverified run turned out; until then it has taught the router nothing."""
        if self.passed is not None:
            raise UserError(f"This run is already recorded as {'passed' if self.passed else 'failed'}.")
        if self._record is None:
            raise UserError("This result did not come from a routed run, so there is nothing to record.")
        self._record(passed)
        self.passed = passed


Message = UserMessage | AssistantMessage | SystemMessage | ResultMessage
Verify = str | Callable[[ResultMessage], bool | Awaitable[bool]]


@dataclass
class RunOptions:
    """What both fronts can set for a run. Every field is optional."""

    model: str | None = AUTO  # "auto": the router picks harness + model. Or pin one, by name or CLI id.
    harness: str | None = None  # pin a harness by name, e.g. "Codex"
    effort: str | None = None  # pin the reasoning effort: "low", "medium", "high", "xhigh" or "max"
    cwd: str | os.PathLike[str] | None = None
    permission_mode: PermissionMode = "acceptEdits"
    max_turns: int | None = None
    max_budget_usd: float | None = None  # only setups expected to cost at most this are picked
    env: dict[str, str] = field(default_factory=dict)
    resume: str | None = None  # session id of an earlier run to continue; needs a pinned harness
    verify: Verify | None = None  # shell command (exit 0 passes) or callable(ResultMessage) -> bool
    task_key: str | None = None  # stable name of a repeatable job, so its history accumulates
    prefer: Prefer | str = Prefer.QUALITY
    harnesses: Sequence[Harness] | None = None  # default: the built-in Codex and Claude Code drivers
    models: Sequence[str] | None = None  # restrict auto picks to these models


@dataclass
class MoyaiAgentOptions(RunOptions):
    """Options for query() and MoyaiSDKClient, the counterpart of ClaudeAgentOptions."""

    system_prompt: str | None = None
    state: str | os.PathLike[str] | None = None  # router file; default ~/.moyai/sdk/router.json
