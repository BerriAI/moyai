"""Token prices, for turning reported token usage into USD when a run reports no cost."""

from __future__ import annotations

from dataclasses import dataclass

MILLION = 1_000_000


@dataclass(frozen=True)
class Price:
    """USD per million tokens."""

    input: float
    cached_input: float
    output: float

    def cost(self, input_tokens: int = 0, cached_input_tokens: int = 0, output_tokens: int = 0) -> float:
        """input_tokens includes the cached ones, as Codex and Harbor both report it."""
        fresh = input_tokens - cached_input_tokens
        return (fresh * self.input + cached_input_tokens * self.cached_input + output_tokens * self.output) / MILLION
