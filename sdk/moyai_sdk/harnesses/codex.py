"""Codex CLI driver: `codex exec --json`."""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..errors import ProcessError
from ..types import AssistantMessage, TextBlock, ThinkingBlock, ToolResultBlock, ToolUseBlock, UserMessage
from .base import CLIHarness, HarnessEvent, HarnessResult, HarnessTask

MILLION = 1_000_000
SANDBOX = {"default": "read-only", "plan": "read-only", "acceptEdits": "workspace-write"}
BYPASS = "--dangerously-bypass-approvals-and-sandbox"


@dataclass(frozen=True)
class Price:
    """USD per million tokens. Codex reports token usage, not cost, so cost is usage times these."""

    input: float
    cached_input: float
    output: float

    def cost(self, usage: dict[str, Any]) -> float:
        cached = usage.get("cached_input_tokens", 0)
        fresh = usage.get("input_tokens", 0) - cached
        return (fresh * self.input + cached * self.cached_input + usage.get("output_tokens", 0) * self.output) / MILLION


# List prices from LiteLLM's model_prices_and_context_window.json, read 2026-12-06.
PRICES = {
    "gpt-6.2-sol": Price(2.0, 0.1, 10.0),
    "gpt-6.2-astra": Price(8.0, 0.4, 40.0),
    "gpt-6.1-sol": Price(2.0, 0.1, 10.0),
    "gpt-6.1-terra": Price(1.0, 0.05, 5.0),
    "gpt-6-astra": Price(10.0, 1.0, 50.0),
    "gpt-6-sol": Price(2.0, 0.2, 10.0),
    "gpt-6-luna": Price(0.1, 0.01, 0.5),
}


class Codex(CLIHarness):
    name = "Codex"
    binary = "codex"
    api_key_env = "OPENAI_API_KEY"
    install_hint = "npm install -g @openai/codex"
    models = {
        "GPT-6.2 Sol": "gpt-6.2-sol",
        "GPT-6.2 Astra": "gpt-6.2-astra",
        "GPT-6.1 Sol": "gpt-6.1-sol",
        "GPT-6.1 Terra": "gpt-6.1-terra",
        "GPT-6 Astra": "gpt-6-astra",
        "GPT-6 Sol": "gpt-6-sol",
        "GPT-6 Luna": "gpt-6-luna",
    }

    def __init__(self, cli_path: str | None = None, prices: dict[str, Price] | None = None) -> None:
        super().__init__(cli_path)
        self.prices = PRICES if prices is None else prices

    def _has_credentials(self) -> bool:
        return super()._has_credentials() or (Path.home() / ".codex" / "auth.json").exists()

    def _args(self, task: HarnessTask) -> list[str]:
        options = task.options
        args = ["exec", "resume", options.resume] if options.resume else ["exec"]
        args += ["--json", "--skip-git-repo-check", "--model", task.model_id]
        if task.setup.effort:
            args += ["-c", f'model_reasoning_effort="{task.setup.effort}"']
        if options.permission_mode == "bypassPermissions":
            args.append(BYPASS)
        elif options.resume:  # `exec resume` takes no --sandbox flag
            args += ["-c", f'sandbox_mode="{SANDBOX[options.permission_mode]}"']
        else:
            args += ["--sandbox", SANDBOX[options.permission_mode]]
        prompt = f"{task.system_prompt}\n\n{task.prompt}" if task.system_prompt else task.prompt
        return [*args, prompt]

    async def run(self, task: HarnessTask) -> AsyncIterator[HarnessEvent]:
        result = HarnessResult(result=None, session_id=task.options.resume or "", num_turns=0)
        async for event in self._json_lines(self._args(task), task):
            for message in self._read(event, result, task.model_id):
                yield message
        if result.num_turns == 0 and not result.is_error:
            raise ProcessError("Codex ended without completing a turn.")
        yield result

    def _read(self, event: dict[str, Any], result: HarnessResult, model: str) -> list[AssistantMessage | UserMessage]:
        """Fold one JSONL event into the running result and return the messages it carries."""
        kind = event.get("type")
        if kind == "thread.started":
            result.session_id = event.get("thread_id", "")
        elif kind == "turn.completed":
            result.num_turns += 1
            usage = event.get("usage") or {}
            price = self.prices.get(model)
            result.usage, result.total_cost_usd = usage, price.cost(usage) if price else None
        elif kind in ("turn.failed", "error"):
            error = event.get("error") or event
            result.is_error, result.subtype = True, "error_during_execution"
            result.result = str(error.get("message", error))
        elif kind in ("item.started", "item.completed"):
            item = event.get("item") or {}
            if kind == "item.completed" and item.get("type") == "agent_message":
                result.result = item.get("text", "")
            return item_messages(item, completed=kind == "item.completed", model=model, session_id=result.session_id)
        return []


def item_messages(
    item: dict[str, Any], *, completed: bool, model: str, session_id: str
) -> list[AssistantMessage | UserMessage]:
    """A Codex thread item as messages: text and reasoning when completed, tools as a use then a result."""
    kind, item_id = item.get("type", ""), item.get("id", "")
    if kind in ("agent_message", "reasoning"):
        if not completed:
            return []
        text = item.get("text", "")
        block = TextBlock(text) if kind == "agent_message" else ThinkingBlock(text)
        return [AssistantMessage([block], model, session_id=session_id)]
    if kind == "command_execution":
        if not completed:
            use = ToolUseBlock(item_id, "Bash", {"command": item.get("command", "")})
            return [AssistantMessage([use], model, session_id=session_id)]
        failed = item.get("exit_code") not in (0, None) or item.get("status") == "failed"
        return [UserMessage([ToolResultBlock(item_id, item.get("aggregated_output", ""), failed)])]
    if not completed:
        return []
    details = {key: value for key, value in item.items() if key not in ("id", "type")}
    use = AssistantMessage([ToolUseBlock(item_id, kind, details)], model, session_id=session_id)
    return [use, UserMessage([ToolResultBlock(item_id, str(item.get("status", "")), item.get("status") == "failed")])]
