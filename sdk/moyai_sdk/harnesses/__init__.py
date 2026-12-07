"""Harness drivers. Subclass Harness to add one."""

from .base import CLIHarness, Harness, HarnessEvent, HarnessResult, HarnessTask
from .claude_code import ClaudeCode
from .codex import Codex, Price


def default_harnesses() -> list[Harness]:
    return [Codex(), ClaudeCode()]


__all__ = [
    "CLIHarness",
    "ClaudeCode",
    "Codex",
    "Harness",
    "HarnessEvent",
    "HarnessResult",
    "HarnessTask",
    "Price",
    "default_harnesses",
]
