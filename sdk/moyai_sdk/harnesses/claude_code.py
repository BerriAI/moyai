"""Claude Code driver: `claude -p --output-format stream-json`."""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

from ..errors import ProcessError
from ..types import AssistantMessage, ContentBlock, TextBlock, ThinkingBlock, ToolResultBlock, ToolUseBlock, UserMessage
from .base import CLIHarness, HarnessEvent, HarnessResult, HarnessTask


class ClaudeCode(CLIHarness):
    name = "Claude Code"
    binary = "claude"
    api_key_env = "ANTHROPIC_API_KEY"
    install_hint = "npm install -g @anthropic-ai/claude-code"
    models = {
        "Opus 5.5": "claude-opus-5-5",
        "Opus 5": "claude-opus-5",
        "Sonnet 5.5": "claude-sonnet-5-5",
        "Sonnet 5": "claude-sonnet-5",
        "Haiku 5.5": "claude-haiku-5-5",
        "Fable 5.2": "claude-fable-5-2",
        "Fable 5.1": "claude-fable-5-1",
        "Fable 5": "claude-fable-5",
    }

    def _args(self, task: HarnessTask) -> list[str]:
        options = task.options
        args = ["-p", task.prompt, "--output-format", "stream-json", "--verbose"]
        args += ["--model", task.model_id, "--permission-mode", options.permission_mode]
        if task.setup.effort:
            args += ["--effort", task.setup.effort]
        if task.system_prompt:
            args += ["--append-system-prompt", task.system_prompt]
        if options.max_turns is not None:
            args += ["--max-turns", str(options.max_turns)]
        if options.max_budget_usd is not None:
            args += ["--max-budget-usd", str(options.max_budget_usd)]
        if options.resume:
            args += ["--resume", options.resume]
        return args

    async def run(self, task: HarnessTask) -> AsyncIterator[HarnessEvent]:
        result: HarnessResult | None = None
        try:
            async for event in self._json_lines(self._args(task), task):
                parsed = parse_event(event)
                if isinstance(parsed, HarnessResult):
                    result = parsed
                elif parsed is not None:
                    yield parsed
        except ProcessError:
            if result is None:  # Claude Code exits non-zero after reporting an errored result; that result stands
                raise
        if result is None:
            raise ProcessError("Claude Code ended without a result event.")
        yield result


def parse_event(event: dict[str, Any]) -> HarnessEvent | None:
    """One stream-json event as a message or the final result; None for events that carry neither."""
    kind = event.get("type")
    if kind == "result":
        return _result(event)
    message = event.get("message")
    if not isinstance(message, dict) or kind not in ("assistant", "user"):
        return None
    content = message.get("content")
    blocks = [block for block in map(_block, content) if block is not None] if isinstance(content, list) else []
    parent = event.get("parent_tool_use_id")
    if kind == "assistant":
        return AssistantMessage(blocks, message.get("model", ""), parent, message.get("usage"), event.get("session_id"))
    return UserMessage(blocks if isinstance(content, list) else str(content or ""), parent)


def _block(raw: dict[str, Any]) -> ContentBlock | None:
    kind = raw.get("type")
    if kind == "text":
        return TextBlock(raw.get("text", ""))
    if kind == "thinking":
        return ThinkingBlock(raw.get("thinking", ""), raw.get("signature", ""))
    if kind == "tool_use":
        return ToolUseBlock(raw.get("id", ""), raw.get("name", ""), raw.get("input") or {})
    if kind == "tool_result":
        return ToolResultBlock(raw.get("tool_use_id", ""), raw.get("content"), raw.get("is_error"))
    return None


def _result(event: dict[str, Any]) -> HarnessResult:
    models = event.get("modelUsage")
    return HarnessResult(
        result=event.get("result"),
        session_id=event.get("session_id", ""),
        is_error=bool(event.get("is_error")),
        subtype=event.get("subtype", "success"),
        num_turns=event.get("num_turns", 1),
        duration_api_ms=event.get("duration_api_ms", 0),
        stop_reason=event.get("stop_reason"),
        usage=event.get("usage"),
        total_cost_usd=event.get("total_cost_usd"),
        model=max(models, key=lambda name: models[name].get("costUSD", 0.0)) if models else None,
    )
