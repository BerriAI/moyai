"""Moyai agent SDK: hand a coding task to an agent; it picks the harness and model that past results favour.

Two fronts over one engine: Agent + Runner (OpenAI Agents SDK style) and query() + MoyaiAgentOptions
(Claude Agent SDK style). The routing engine itself is moyai_sdk.router.
"""

from .agents import (
    Agent,
    AgentUpdatedStreamEvent,
    MessageOutputItem,
    RawResponsesStreamEvent,
    ReasoningItem,
    RunConfig,
    RunItem,
    RunItemStreamEvent,
    Runner,
    RunResult,
    RunResultStreaming,
    StreamEvent,
    ToolCallItem,
    ToolCallOutputItem,
)
from .client import MoyaiSDKClient, query
from .errors import (
    CLINotFoundError,
    MoyaiSDKError,
    NoSetupsError,
    ProcessError,
    UnknownNameError,
    UserError,
    VerifyError,
)
from .harnesses import ClaudeCode, Codex, Harness, HarnessResult, HarnessTask
from .router import Router, Setup
from .types import (
    AssistantMessage,
    ContentBlock,
    Message,
    MoyaiAgentOptions,
    Prefer,
    ResultMessage,
    SystemMessage,
    TextBlock,
    ThinkingBlock,
    ToolResultBlock,
    ToolUseBlock,
    UserMessage,
)

__version__ = "0.1.0"

__all__ = [
    "Agent",
    "AgentUpdatedStreamEvent",
    "AssistantMessage",
    "CLINotFoundError",
    "ClaudeCode",
    "Codex",
    "ContentBlock",
    "Harness",
    "HarnessResult",
    "HarnessTask",
    "Message",
    "MessageOutputItem",
    "MoyaiAgentOptions",
    "MoyaiSDKClient",
    "MoyaiSDKError",
    "NoSetupsError",
    "Prefer",
    "ProcessError",
    "RawResponsesStreamEvent",
    "ReasoningItem",
    "ResultMessage",
    "RunConfig",
    "RunItem",
    "RunItemStreamEvent",
    "RunResult",
    "RunResultStreaming",
    "Runner",
    "Router",
    "Setup",
    "StreamEvent",
    "SystemMessage",
    "TextBlock",
    "ThinkingBlock",
    "ToolCallItem",
    "ToolCallOutputItem",
    "ToolResultBlock",
    "ToolUseBlock",
    "UnknownNameError",
    "UserError",
    "UserMessage",
    "VerifyError",
    "query",
]
